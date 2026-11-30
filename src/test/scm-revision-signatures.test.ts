/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { ScmSnapshot } from '../core/scm-model';
import { computeRevisionSignatures, diffRevisionSignatures } from '../core/scm-revision-signatures';
import './vitest-utils';

function makeSnapshot(options: {
    parentCommitId?: string;
    ancestors?: { changeId: string; commitId: string }[];
}): ScmSnapshot {
    return {
        currentEntry: options.parentCommitId ? { parents: [{ commit_id: options.parentCommitId }] } : undefined,
        ancestors: (options.ancestors ?? []).map((ancestor) => ({
            entry: { change_id: ancestor.changeId, commit_id: ancestor.commitId },
        })),
    } as unknown as ScmSnapshot;
}

describe('computeRevisionSignatures', () => {
    it('signs the working copy by its parent commit, not by the working copy content', () => {
        const signatures = computeRevisionSignatures(makeSnapshot({ parentCommitId: 'parent-1' }));
        expect(signatures.get('@')).toBe('parent-1');
    });

    it('signs every listed ancestor by its commit id', () => {
        const signatures = computeRevisionSignatures(
            makeSnapshot({
                parentCommitId: 'parent-1',
                ancestors: [
                    { changeId: 'aaa', commitId: 'commit-a' },
                    { changeId: 'bbb', commitId: 'commit-b' },
                ],
            }),
        );
        expect([...signatures.entries()]).toEqual([
            ['@', 'parent-1'],
            ['aaa', 'commit-a'],
            ['bbb', 'commit-b'],
        ]);
    });

    it('returns an empty map without a snapshot', () => {
        expect(computeRevisionSignatures(undefined).size).toBe(0);
    });
});

describe('diffRevisionSignatures', () => {
    it('reports rewritten, new, and removed revisions only', () => {
        const previous = new Map([
            ['@', 'parent-1'],
            ['aaa', 'commit-a'],
            ['bbb', 'commit-b'],
        ]);
        const next = new Map([
            ['@', 'parent-1'],
            ['aaa', 'commit-a2'],
            ['ccc', 'commit-c'],
        ]);

        expect([...diffRevisionSignatures(previous, next)]).toEqual(['aaa', 'ccc', 'bbb']);
    });

    it('is empty when nothing changed', () => {
        const previous = new Map([['@', 'parent-1']]);
        expect(diffRevisionSignatures(previous, new Map(previous)).size).toBe(0);
    });
});
