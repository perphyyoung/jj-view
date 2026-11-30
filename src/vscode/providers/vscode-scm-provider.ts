/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as vscode from 'vscode';
import { DiffTabCleaner } from '../../core/diff-tab-cleaner';
import { JjContextKey } from '../../core/jj-context-keys';
import { JjDecorationModel } from '../../core/jj-decoration-model';
import type { JjRepository } from '../../core/jj-repository';
import type { JjRepositoryManager } from '../../core/jj-repository-manager';
import type { JjService } from '../../core/jj-service';
import type { JjStatusEntry } from '../../core/jj-types';
import { ScmModel, type ScmSnapshot } from '../../core/scm-model';
import { createJjResourceState, type JjResourceState } from '../../core/scm-resource-state';
import { computeRevisionSignatures, diffRevisionSignatures } from '../../core/scm-revision-signatures';
import { getRepoRelativePath, type Uri } from '../../core/uri-utils';
import type { LoggerChannel } from '../../utils/output-channel';
import { VsCodeDecorationProvider } from './vscode-decoration-provider';
import type { VsCodeEditFsProvider } from './vscode-edit-fs-provider';
import type { VsCodeViewFsProvider } from './vscode-view-fs-provider';

export class VsCodeScmProvider implements vscode.Disposable {
    private _disposed = false;
    private readonly disposables: vscode.Disposable[] = [];
    private _inputBoxFallback = '';
    /** True while `_inputBoxFallback` holds text the user typed and has not committed yet. */
    private _draftDirty = false;
    private _lastKnownDescription = '';
    private _lastKnownCommitId = '';
    /** Whether the latest snapshot was built while this repository was focused. */
    private _snapshotFocused = false;
    /** Revision → commit id from the previous render, used to skip no-op diff reloads. */
    private _revisionSignatures = new Map<string, string>();
    private readonly _diffTabCleaner: DiffTabCleaner;

    public readonly scmModel: ScmModel;
    public readonly decorationProvider: VsCodeDecorationProvider;

    get parentMutable(): boolean {
        return this.scmModel.parentMutable;
    }

    get hasChild(): boolean {
        return this.scmModel.hasChild;
    }

    get jj(): JjService {
        return this.repo.jj;
    }

    get onDidChangeStatus(): vscode.Event<void> {
        return (listener, thisArgs, disposables) => {
            const disposable = this.scmModel.onDidChangeStatus(() => listener.call(thisArgs));
            if (disposables) {
                disposables.push(disposable);
            }
            return disposable;
        };
    }

    constructor(
        public readonly context: vscode.ExtensionContext,
        public readonly repo: JjRepository,
        public readonly outputChannel: LoggerChannel,
        public readonly repositoryManager: JjRepositoryManager,
        public readonly viewFileSystemProvider?: VsCodeViewFsProvider,
        public readonly editProvider?: VsCodeEditFsProvider,
        public readonly isFocused: () => boolean = () => true,
        scmModel?: ScmModel,
        /**
         * Builds the first snapshot right away. Non-focused repositories skip it: the
         * Repositories view requests their summaries once it becomes visible, which keeps
         * activation from spawning a jj process per repository at once.
         */
        initialRefresh = true,
    ) {
        this.scmModel = scmModel ?? new ScmModel(repo, outputChannel);
        this.disposables.push(this.scmModel);

        const workspaceRoot = repo.rootUri.fsPath;
        const decorationModel = new JjDecorationModel(this.jj, workspaceRoot);
        this.decorationProvider = new VsCodeDecorationProvider(decorationModel);

        const belongsToRepo = (uri: Uri) => {
            return this.repositoryManager.getRepositoryForUri(uri) === this.repo;
        };
        this._diffTabCleaner = new DiffTabCleaner(
            this.jj,
            belongsToRepo,
            this.repositoryManager.host,
            this.outputChannel,
        );

        this.disposables.push(this.decorationProvider);

        this.disposables.push(
            this.scmModel.onDidChangeSnapshot(async (snapshot) => {
                this._snapshotFocused = this.repo.isFocused;
                await this.renderSnapshot(snapshot);
            }),
        );

        // A snapshot built while the repository was not focused skips the mutable ancestors
        // (the Changes view would then show no history). Rebuild once it becomes focused.
        this.disposables.push(
            this.repositoryManager.onDidChangeFocusedRepository(() => {
                if (this._disposed || !this.repo.isFocused || this._snapshotFocused) {
                    return;
                }
                void this.refresh({ forceSnapshot: true, reason: 'focused after unfocused snapshot' }).catch(
                    (err: unknown) => {
                        this.outputChannel.error('[VsCodeScmProvider] Focus refresh failed', err as Error);
                    },
                );
            }),
        );

        // Initial refresh. Only the focused repository forces a snapshot during activation.
        if (initialRefresh) {
            this.refresh({ forceSnapshot: this.isFocused(), reason: 'initialization' }).catch((err) => {
                try {
                    this.outputChannel.error(`[VsCodeScmProvider] Initial refresh failed: ${err}`);
                } catch {
                    // Ignore channel closed errors
                }
            });
        }
    }

    public async refresh(options: { forceSnapshot?: boolean; reason?: string } = {}): Promise<void> {
        await this.scmModel.refresh(options);
    }

    public handleSelectionChange(commitIds: string[]): void {
        this.scmModel.handleSelectionChange(commitIds);
    }

    public getSelectedCommitIds(): string[] {
        return this.scmModel.getSelectedCommitIds();
    }

    /** Exposed so the Changes view can tell "no data" from "built while unfocused". */
    public get snapshotBuiltFocused(): boolean {
        return this._snapshotFocused;
    }

    public get inputBoxValue(): string {
        return this._inputBoxFallback;
    }

    /**
     * Records what the user typed in the changes view. A draft stays authoritative until it is
     * committed or cleared: a refresh must never overwrite it with the (empty) description of
     * the working-copy commit.
     */
    public setDraft(value: string): void {
        this._inputBoxFallback = value;
        this._draftDirty = value.length > 0;
    }

    /** Drops the draft after it was committed or applied as the working-copy description. */
    public clearDraft(): void {
        this._inputBoxFallback = '';
        this._draftDirty = false;
        this._lastKnownDescription = '';
    }

    private async renderSnapshot(snapshot: ScmSnapshot): Promise<void> {
        if (this._disposed) {
            return;
        }

        const openDiffOnClick = this.repo.host.config.get<boolean>('openDiffOnClick', true) ?? true;
        const currentEntry = snapshot.currentEntry;

        if (currentEntry && !this._draftDirty) {
            const desc = snapshot.description;
            const commitId = currentEntry.commit_id;
            const currentValue = this._inputBoxFallback;

            if (
                currentValue === '' ||
                this._lastKnownCommitId !== commitId ||
                currentValue === this._lastKnownDescription
            ) {
                this._inputBoxFallback = desc;
                this._lastKnownDescription = desc;
                this._lastKnownCommitId = commitId;
            }
        }

        if (this.isFocused()) {
            await this.repo.host.commands.setContextKey(JjContextKey.ParentMutable, snapshot.parentMutable);
            await this.repo.host.commands.setContextKey(JjContextKey.HasChild, snapshot.hasChild);
        }

        const decorationMap = new Map<string, JjStatusEntry>();

        for (const c of snapshot.workingCopyChanges) {
            const state = this.toResourceState(c, currentEntry?.change_id || '@', {
                squashable: snapshot.parentMutable,
                // The working copy is always mutable, even when its parent was pushed.
                allowSplitCommit: true,
                multipleAncestors: snapshot.ancestors.length > 1,
                openDiffOnClick,
                hasChild: snapshot.hasChild,
            });
            decorationMap.set(state.resourceUri.toString(), c);
            decorationMap.set(getRepoRelativePath(state.resourceUri, this.jj.workspaceRoot), c);
        }

        for (const cPath of snapshot.conflictedPaths) {
            const entry: JjStatusEntry = { path: cPath, status: 'modified', conflicted: true };
            const state = this.toResourceState(entry, currentEntry?.change_id || '@', {
                openDiffOnClick,
                inConflictGroup: true,
            });
            decorationMap.set(state.resourceUri.toString(), entry);
            decorationMap.set(getRepoRelativePath(state.resourceUri, this.jj.workspaceRoot), entry);
        }

        for (const ancestor of snapshot.ancestors) {
            const remainingAncestors = snapshot.ancestors.length - 1 - snapshot.ancestors.indexOf(ancestor);
            for (const c of ancestor.changes) {
                const state = this.toResourceState(c, ancestor.entry.change_id, {
                    editable: ancestor.isMutable,
                    squashable: ancestor.canSquash,
                    // Listings only contain mutable ancestors, so splitting is allowed even
                    // when the ancestor's parent is immutable (e.g. already pushed).
                    allowSplitCommit: ancestor.isMutable,
                    multipleAncestors: remainingAncestors > 0,
                    openDiffOnClick,
                });
                decorationMap.set(state.resourceUri.toString(), c);
            }
        }

        this.decorationProvider.updateScmAndTrackedStatus(decorationMap);

        // Only reload virtual files whose revision was actually rewritten. Notifying every
        // tracked URI on each snapshot made open diff editors flash while nothing had changed.
        const signatures = computeRevisionSignatures(snapshot);
        const changedRevisions = diffRevisionSignatures(this._revisionSignatures, signatures);
        this._revisionSignatures = signatures;
        const scope = {
            root: this.repo.rootUri.fsPath,
            knownRevisions: new Set(signatures.keys()),
            changedRevisions,
        };
        this.viewFileSystemProvider?.invalidateCache(scope);
        this.editProvider?.invalidateCache(scope);

        await this._diffTabCleaner.closeInvalidDiffEditors();
    }

    private toResourceState(
        entry: JjStatusEntry,
        revision = '@',
        options: Parameters<typeof createJjResourceState>[3] = {},
    ): JjResourceState {
        return createJjResourceState(entry, revision, this.repo.rootUri.fsPath, {
            ...options,
            workingCopyChangeId: this.scmModel.currentEntry?.change_id,
        });
    }

    dispose(): void {
        this._disposed = true;
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables.length = 0;
    }
}
