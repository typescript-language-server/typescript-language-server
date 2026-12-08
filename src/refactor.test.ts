/*
 * Copyright (C) 2026 TypeFox and others.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
 */

import { describe, it, expect } from 'vitest';
import { Commands } from './commands.js';
import { provideRefactors } from './refactor.js';
import type { ts } from './ts-protocol.js';

const args: ts.server.protocol.FileRangeRequestArgs = {
    file: '/test.ts',
    startLine: 1,
    startOffset: 1,
    endLine: 1,
    endOffset: 5,
};

describe('provideRefactors', () => {
    it('returns an apply action for each action of a non-inlineable refactor', () => {
        const refactor: ts.server.protocol.ApplicableRefactorInfo = {
            name: 'Plugin refactor',
            description: 'Plugin refactor',
            inlineable: false,
            actions: [
                { name: 'first', description: 'First action' },
                { name: 'second', description: 'Second action' },
            ],
        };
        const actions = provideRefactors([refactor], args, {});
        expect(actions.map(action => action.command)).toEqual([
            {
                title: 'First action',
                command: Commands.APPLY_REFACTORING,
                arguments: [{ ...args, refactor: 'Plugin refactor', action: 'first' }],
            },
            {
                title: 'Second action',
                command: Commands.APPLY_REFACTORING,
                arguments: [{ ...args, refactor: 'Plugin refactor', action: 'second' }],
            },
        ]);
    });
});
