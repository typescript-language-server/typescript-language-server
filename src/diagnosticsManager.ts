/*
 * Copyright (C) 2017, 2018 TypeFox and others.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
 */

import * as lsp from 'vscode-languageserver';
import debounce from 'p-debounce';
import type FileConfigurationManager from './features/fileConfigurationManager.js';
import type { WorkspaceConfigurationLanguageOptions } from './features/fileConfigurationManager.js';
import type { Logger } from './utils/logger.js';
import { toDiagnostic } from './protocol-translation.js';
import type { SupportedFeatures } from './ts-protocol.js';
import type { ts } from './ts-protocol.js';
import { DiagnosticKind } from './ts-client.js';
import { ClientCapability, type ITypeScriptServiceClient } from './typescriptService.js';

// Unused declarations/imports, unreachable code, unused labels, switch fallthrough and missing returns.
const styleCheckCodes = new Set([6133, 6138, 6192, 6196, 7027, 7028, 7029, 7030]);

class FileDiagnostics {
    private closed = false;
    private enabled = true;
    private reportStyleChecksAsWarnings = false;
    private ignoredCodes?: ReadonlySet<number>;
    private readonly diagnosticsPerKind = new Map<DiagnosticKind, ts.server.protocol.Diagnostic[]>();
    private readonly firePublishDiagnostics = debounce(() => this.publishDiagnostics(), 50);

    constructor(
        protected readonly uri: string,
        protected readonly onPublishDiagnostics: (params: lsp.PublishDiagnosticsParams) => void,
        protected readonly client: ITypeScriptServiceClient,
        protected readonly features: SupportedFeatures,
    ) {}

    public configure(settings: WorkspaceConfigurationLanguageOptions, ignoredCodes: ReadonlySet<number>): void {
        const enabled = settings.validate?.enable ?? true;
        const warnings = settings.reportStyleChecksAsWarnings ?? false;
        if (
            this.enabled === enabled &&
            this.reportStyleChecksAsWarnings === warnings &&
            this.ignoredCodes === ignoredCodes
        ) {
            return;
        }
        this.enabled = enabled;
        this.reportStyleChecksAsWarnings = warnings;
        this.ignoredCodes = ignoredCodes;
        if (this.diagnosticsPerKind.size) {
            this.publishDiagnostics();
        }
    }

    public update(kind: DiagnosticKind, diagnostics: ts.server.protocol.Diagnostic[]): void {
        if (this.diagnosticsPerKind.get(kind)?.length === 0 && diagnostics.length === 0) {
            return;
        }

        this.diagnosticsPerKind.set(kind, diagnostics);
        // oxlint-disable-next-line typescript/no-floating-promises
        this.firePublishDiagnostics();
    }

    private publishDiagnostics() {
        if (this.closed || !this.features.diagnosticsSupport) {
            return;
        }
        const diagnostics = this.getDiagnostics();
        this.onPublishDiagnostics({ uri: this.uri, diagnostics });
    }

    public getDiagnostics(): lsp.Diagnostic[] {
        if (!this.enabled) {
            return [];
        }
        const result: lsp.Diagnostic[] = [];
        for (const diagnostics of this.diagnosticsPerKind.values()) {
            for (const diagnostic of diagnostics) {
                // Keep the original diagnostics so settings changes take effect without an edit.
                if (diagnostic.code !== undefined && this.ignoredCodes?.has(diagnostic.code)) {
                    continue;
                }
                const converted = toDiagnostic(diagnostic, this.client, this.features);
                if (
                    this.reportStyleChecksAsWarnings &&
                    diagnostic.category === 'error' &&
                    diagnostic.code !== undefined &&
                    styleCheckCodes.has(diagnostic.code)
                ) {
                    converted.severity = lsp.DiagnosticSeverity.Warning;
                }
                result.push(converted);
            }
        }
        return result;
    }

    public onDidClose(): void {
        this.diagnosticsPerKind.clear();
        this.publishDiagnostics();
        this.closed = true;
    }

    public async waitForDiagnosticsForTesting(): Promise<void> {
        return new Promise(resolve => {
            const interval = setInterval(() => {
                if (this.diagnosticsPerKind.size === 3) {
                    // Must include all types of `DiagnosticKind`.
                    clearInterval(interval);
                    this.publishDiagnostics();
                    resolve();
                }
            }, 50);
        });
    }
}

export class DiagnosticsManager {
    protected readonly diagnostics = new Map<string, FileDiagnostics>();
    private ignoredDiagnosticCodes: Set<number> = new Set();

    constructor(
        protected readonly publishDiagnostics: (params: lsp.PublishDiagnosticsParams) => void,
        protected readonly client: ITypeScriptServiceClient,
        protected readonly features: SupportedFeatures,
        protected readonly logger: Logger,
        private readonly fileConfigurationManager: FileConfigurationManager,
    ) {}

    updateDiagnostics(kind: DiagnosticKind, file: string, diagnostics: ts.server.protocol.Diagnostic[]): void {
        if (
            kind !== DiagnosticKind.Syntax &&
            !this.client.hasCapabilityForResource(this.client.toResource(file), ClientCapability.Semantic)
        ) {
            return;
        }

        const uri = this.client.toResourceUri(file);
        const diagnosticsForFile = this.diagnostics.get(uri) || this.createFileDiagnostics(uri);
        diagnosticsForFile.update(kind, diagnostics);
    }

    updateConfiguration(): void {
        const codes = new Set(this.fileConfigurationManager.workspaceConfiguration.diagnostics?.ignoredCodes);
        if (
            codes.size !== this.ignoredDiagnosticCodes.size ||
            [...codes].some(code => !this.ignoredDiagnosticCodes.has(code))
        ) {
            this.ignoredDiagnosticCodes = codes;
        }
        for (const [uri, diagnostics] of this.diagnostics) {
            this.configureFile(uri, diagnostics);
        }
    }

    private createFileDiagnostics(uri: string): FileDiagnostics {
        const diagnostics = new FileDiagnostics(uri, this.publishDiagnostics, this.client, this.features);
        this.configureFile(uri, diagnostics);
        this.diagnostics.set(uri, diagnostics);
        return diagnostics;
    }

    private configureFile(uri: string, diagnostics: FileDiagnostics): void {
        const document = this.client.toOpenDocument(uri, { suppressAlertOnFailure: true });
        const settings = document ? this.fileConfigurationManager.getWorkspacePreferencesForFile(document) : {};
        diagnostics.configure(settings, this.ignoredDiagnosticCodes);
    }

    public getDiagnosticsForFile(file: string): lsp.Diagnostic[] {
        const uri = this.client.toResourceUri(file);
        return this.diagnostics.get(uri)?.getDiagnostics() || [];
    }

    public onDidCloseFile(file: string): void {
        const uri = this.client.toResourceUri(file);
        const diagnosticsForFile = this.diagnostics.get(uri);
        diagnosticsForFile?.onDidClose();
        this.diagnostics.delete(uri);
    }

    /**
     * Immediately publish empty diagnostics for a file. Used to clear stale diagnostics
     * when a file changes, before fresh diagnostics arrive from tsserver.
     */
    public clearDiagnosticsForFile(file: string): void {
        if (!this.features.diagnosticsSupport) {
            return;
        }
        const uri = this.client.toResourceUri(file);
        const diagnosticsForFile = this.diagnostics.get(uri);
        if (diagnosticsForFile) {
            // onDidClose clears per-kind state, publishes empty diagnostics,
            // and sets closed=true to neutralize any pending debounced publish.
            diagnosticsForFile.onDidClose();
            this.diagnostics.delete(uri);
        } else {
            this.publishDiagnostics({ uri, diagnostics: [] });
        }
    }

    /**
     * A testing function to clear existing file diagnostics, request fresh ones and wait for all to arrive.
     */
    public async waitForDiagnosticsForTesting(file: string): Promise<void> {
        const uri = this.client.toResourceUri(file);
        let diagnosticsForFile = this.diagnostics.get(uri);
        if (diagnosticsForFile) {
            diagnosticsForFile.onDidClose();
        }
        diagnosticsForFile = this.createFileDiagnostics(uri);
        // Normally diagnostics are delayed by 300ms. This will trigger immediate request.
        this.client.requestDiagnosticsForTesting();
        await diagnosticsForFile.waitForDiagnosticsForTesting();
    }
}
