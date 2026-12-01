/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Disposable, type Event, EventEmitter } from './host/events';
import type { JjRepositoryManager } from './jj-repository-manager';
import { getRevisionFromUri, Uri } from './uri-utils';

/**
 * Narrows change notifications to the files whose content can have changed. Without it every
 * tracked URI is reported on each repository refresh, which reloads open diff editors even
 * when their content is identical.
 */
export interface InvalidationScope {
    /** Only notify URIs belonging to this repository root. */
    root?: string;
    /** Revisions whose content is derived from the current snapshot. */
    knownRevisions?: ReadonlySet<string>;
    /** Revisions rewritten since the previous snapshot. */
    changedRevisions?: ReadonlySet<string>;
}

/**
 * Manages URI access tracking, reference-counted file watchers,
 * and change event emission for virtual filesystem providers.
 */
export class VirtualFsUriTracker implements Disposable {
    private readonly _onDidChangeFile = new EventEmitter<Uri[]>();
    readonly onDidChangeFile: Event<Uri[]> = this._onDidChangeFile.event;

    private readonly _knownUris = new Set<string>();
    private readonly _watchedUris = new Map<string, number>();
    /** URIs whose last read failed; they are retried on the next refresh regardless of scope. */
    private readonly _uncertainUris = new Set<string>();
    private _isDisposed = false;

    constructor(private readonly _repositoryManager: JjRepositoryManager) {}

    recordAccess(uri: Uri): void {
        if (this._isDisposed) {
            return;
        }
        this._knownUris.add(uri.toString());
    }

    watch(uri: Uri): Disposable {
        if (this._isDisposed) {
            return { dispose: () => {} };
        }
        const key = uri.toString();
        this._watchedUris.set(key, (this._watchedUris.get(key) || 0) + 1);
        let isDisposed = false;
        return {
            dispose: () => {
                if (isDisposed) {
                    return;
                }
                isDisposed = true;
                this._decrementWatcher(key);
            },
        };
    }

    private _decrementWatcher(key: string): void {
        if (this._isDisposed) {
            return;
        }
        const count = (this._watchedUris.get(key) || 0) - 1;
        if (count <= 0) {
            this._watchedUris.delete(key);
            return;
        }
        this._watchedUris.set(key, count);
    }

    /** Marks a URI whose content could not be read; the next refresh re-reads it. */
    markUncertain(uri: Uri): void {
        if (this._isDisposed) {
            return;
        }
        this._uncertainUris.add(uri.toString());
    }

    fireChangeEvents(extraUris: readonly Uri[] = [], scope?: InvalidationScope): Uri[] {
        if (this._isDisposed) {
            return [];
        }
        const urisToNotify = new Set<string>([
            ...this._knownUris,
            ...this._watchedUris.keys(),
            ...this._uncertainUris,
            ...extraUris.map((u) => u.toString()),
        ]);
        this._knownUris.clear();

        const changedUris: Uri[] = [];
        for (const uriStr of urisToNotify) {
            try {
                const uri = Uri.parse(uriStr);
                if (!this._repositoryManager.getRepositoryForUri(uri)) {
                    continue;
                }
                const isUncertain = this._uncertainUris.has(uriStr);
                if (scope && !this._matchesScope(uri, scope, isUncertain)) {
                    continue;
                }
                changedUris.push(uri);
            } catch {
                // Ignore malformed URIs
            }
        }
        if (changedUris.length > 0) {
            this._onDidChangeFile.fire(changedUris);
            // One retry per refresh: if the re-read fails again it re-marks the URI itself.
            for (const uri of changedUris) {
                this._uncertainUris.delete(uri.toString());
            }
        }
        return changedUris;
    }

    private _matchesScope(uri: Uri, scope: InvalidationScope, isUncertain = false): boolean {
        if (scope.root) {
            const repo = this._repositoryManager.getRepositoryForUri(uri);
            if (!repo || repo.rootUri.fsPath !== scope.root) {
                return false;
            }
        }
        if (isUncertain) {
            return true;
        }
        const revision = getRevisionFromUri(uri);
        // Unclassifiable URIs (e.g. "view file at revision") keep the old, always-refresh behaviour.
        if (!revision || !scope.knownRevisions?.has(revision)) {
            return true;
        }
        return scope.changedRevisions?.has(revision) ?? false;
    }

    fireDirectChangeEvents(uris: readonly Uri[]): void {
        if (this._isDisposed || uris.length === 0) {
            return;
        }
        const seen = new Set<string>();
        const dedupedUris: Uri[] = [];
        for (const uri of uris) {
            const key = uri.toString();
            if (!seen.has(key)) {
                seen.add(key);
                dedupedUris.push(uri);
            }
        }
        if (dedupedUris.length > 0) {
            this._onDidChangeFile.fire(dedupedUris);
        }
    }

    dispose(): void {
        this._isDisposed = true;
        this._knownUris.clear();
        this._watchedUris.clear();
        this._uncertainUris.clear();
        this._onDidChangeFile.dispose();
    }
}
