import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Coolhand, CoolhandOptions } from '../src/index';
import { CoolhandCallData } from '../src/types';

function createMockCallData(overrides: Partial<CoolhandCallData> = {}): CoolhandCallData {
  return {
    id: 1,
    timestamp: '2023-01-01T00:00:00Z',
    method: 'POST',
    url: 'https://api.openai.com/v1/chat/completions',
    headers: { 'Content-Type': 'application/json' },
    request_body: { model: 'gpt-4', messages: [{ role: 'user', content: 'Hello' }] },
    response_body: { choices: [{ message: { content: 'Hi there!' } }] },
    response_headers: { 'Content-Type': 'application/json' },
    status_code: 200,
    protocol: 'https',
    ...overrides
  };
}

describe('Coolhand Node Monitor', () => {
  describe('Constructor validation', () => {
    it('should throw error for missing API key', () => {
      expect(() => {
        new Coolhand({} as CoolhandOptions);
      }).toThrow('API key is required');
    });

    it('should initialize successfully with valid options', () => {
      const monitor = new Coolhand({
        apiKey: 'test-key',
        silent: true
      });

      const stats = monitor.getStats();
      expect(stats.totalRequests).toBe(0);
      expect(stats.interceptedCalls).toBe(0);
    });
  });

  describe('excludeApiPatterns glob-style warning (issue #231)', () => {
    let warnSpy: jest.SpyInstance;
    // Constructing a second Coolhand in-process also emits an unrelated "another instance owns
    // interception" warning through console.warn, so only look at the glob-style one.
    const globWarnings = (): string[] => warnSpy.mock.calls
      .map(([msg]) => String(msg))
      .filter(msg => msg.includes('matched as literal substrings'));

    beforeEach(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
    afterEach(() => { warnSpy.mockRestore(); });

    it('warns from the constructor for an entry containing *', () => {
      new Coolhand({ apiKey: 'test-key', silent: true, excludeApiPatterns: ['/internal-*'] });
      expect(globWarnings()).toHaveLength(1);
      expect(globWarnings()[0]).toContain('/internal-*');
    });

    it('warns from the excludeApiPatterns setter for an entry containing *', () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      expect(globWarnings()).toHaveLength(0);
      monitor.excludeApiPatterns = ['*.corp.internal/'];
      expect(globWarnings()).toHaveLength(1);
      expect(monitor.excludeApiPatterns).toEqual(['*.corp.internal/']);
    });

    it('does not warn when no custom patterns are given', () => {
      new Coolhand({ apiKey: 'test-key', silent: true });
      expect(globWarnings()).toHaveLength(0);
    });
  });

  describe('loadPatterns', () => {
    it('resolves immediately when there is no pending patterns file', async () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await expect(monitor.loadPatterns()).resolves.toBeUndefined();
    });
  });

  describe('API configuration', () => {
    it('should use production endpoint', () => {
      const monitor = new Coolhand({
        apiKey: 'test-key',
        silent: true
      });

      const stats = monitor.getStats();
      expect(stats.apiEndpoint).toBe('https://coolhandlabs.com/api/v2/llm_request_logs');
    });
  });

  describe('Header sanitization', () => {
    let monitor: Coolhand;

    beforeEach(() => {
      monitor = new Coolhand({
        apiKey: 'test-key',
        silent: true
      });
    });

    it('should sanitize headers with pattern-based redaction', () => {
      const openaiPattern = {
        name: "OpenAI",
        domains: ["openai.com", "api.openai.com"],
        paths: ["/v1/chat/completions", "/v1/completions", "/v1/embeddings"],
        headers: {
          "authorization": "[REDACTED]",
          "openai-api-key": "[REDACTED]"
        }
      };

      const sanitized = monitor.sanitizeHeaders({
        'authorization': 'Bearer sk-abc123xyz',
        'openai-api-key': 'sk-secret',
        'x-api-key': 'anthropic-key-123',
        'content-type': 'application/json'
      }, openaiPattern);

      expect(sanitized.authorization).toBe('[REDACTED]');
      expect(sanitized['openai-api-key']).toBe('[REDACTED]');
      expect(sanitized['content-type']).toBe('application/json');
    });
  });

  describe('API Pattern loading', () => {
    it('should load API patterns successfully', () => {
      expect(() => {
        new Coolhand({
          apiKey: 'test-key',
          silent: true
        });
      }).not.toThrow();
    });

    it('should handle missing custom patterns file gracefully', () => {
      expect(() => {
        new Coolhand({
          apiKey: 'test-key',
          silent: true,
          patternsFile: './non-existent-file.json'
        });
      }).not.toThrow();
    });
  });

  describe('FeedbackService integration', () => {
    it('should integrate FeedbackService functionality', () => {
      const monitor = new Coolhand({
        apiKey: 'test-key',
        silent: true
      });

      expect(typeof monitor.createFeedback).toBe('function');
      expect(typeof monitor.searchFeedback).toBe('function');
      expect(typeof monitor.getFeedback).toBe('function');
    });
  });

  describe('searchFeedback / getFeedback', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates searchFeedback to FeedbackService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ feedback: [], pagination: {} })) };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.searchFeedback({ sentiment_eq: 2, page: 1 });

      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('q[sentiment_eq]')).toBe('2');
      expect(url.searchParams.get('page')).toBe('1');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ feedback: [], pagination: {} });
    });

    it('delegates getFeedback to FeedbackService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ id: '42' })) };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getFeedback('42');

      expect(capturedUrl).toBe('https://coolhandlabs.com/api/v2/llm_request_log_feedbacks/42');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ id: '42' });
    });
  });

  describe('LoggingService read integration', () => {
    it('should expose getLogContent and searchLogs functions', () => {
      const monitor = new Coolhand({
        apiKey: 'test-key',
        silent: true
      });

      expect(typeof monitor.getLogContent).toBe('function');
      expect(typeof monitor.searchLogs).toBe('function');
      expect(typeof monitor.failureSummary).toBe('function');
    });
  });

  describe('getLogContent / searchLogs', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates getLogContent to LoggingService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ id: 'abc123' })) };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getLogContent('abc123', { section: 'end' });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/llm_request_logs/abc123');
      expect(url.searchParams.get('section')).toBe('end');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ id: 'abc123' });
    });

    it('delegates failureSummary to LoggingService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ total_failed_count: 0 })), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.failureSummary({ daysBack: 14 });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/llm_request_logs/failure_summary');
      expect(url.searchParams.get('days_back')).toBe('14');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ total_failed_count: 0 });
    });

    it('delegates searchLogs to LoggingService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
          ok: true,
          status: 200,
          text: jest.fn().mockResolvedValue(JSON.stringify([])),
          // will_paginate's total_pages is 1 (not 0) for a zero-result set — this fixture mirrors
          // the real wire format rather than the intuitive-but-wrong value.
          headers: new Headers({ 'X-Total-Count': '0', 'X-Total-Pages': '1', 'X-Page': '1', 'X-Per-Page': '25' })
        };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.searchLogs({ model: 'gpt-4', page: 1 });

      const url = new URL(capturedUrl!);
      expect(url.searchParams.get('model')).toBe('gpt-4');
      expect(url.searchParams.get('page')).toBe('1');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.logs).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });
  });

  describe('TemplateService integration', () => {
    it('should expose searchTemplates and getTemplate functions', () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      expect(typeof monitor.searchTemplates).toBe('function');
      expect(typeof monitor.getTemplate).toBe('function');
    });
  });

  describe('searchTemplates / getTemplate', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates searchTemplates to TemplateService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
          ok: true,
          status: 200,
          text: jest.fn().mockResolvedValue(JSON.stringify([])),
          headers: new Headers({ 'X-Total-Count': '0', 'X-Total-Pages': '1', 'X-Page': '1', 'X-Per-Page': '25' })
        };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.searchTemplates({ search: 'summar', includeSystem: true });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/llm_request_templates');
      expect(url.searchParams.get('search')).toBe('summar');
      expect(url.searchParams.get('include_system')).toBe('true');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.templates).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });

    it('delegates getTemplate to TemplateService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ id: 'aaa' })), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getTemplate('aaa');

      expect(capturedUrl).toBe('https://coolhandlabs.com/api/v2/llm_request_templates/aaa');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ id: 'aaa' });
    });
  });

  describe('listStepTemplates / getStepTemplate', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates listStepTemplates to StepTemplateService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
          ok: true,
          status: 200,
          text: jest.fn().mockResolvedValue(JSON.stringify([])),
          headers: new Headers({ 'X-Total-Count': '0', 'X-Total-Pages': '0', 'X-Page': '1', 'X-Per-Page': '25' })
        };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.listStepTemplates({ stepType: 'prompt_step' });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/step_templates');
      expect(url.searchParams.get('step_type')).toBe('prompt_step');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.stepTemplates).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });

    it('delegates getStepTemplate to StepTemplateService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ id: 14 })), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getStepTemplate(14, { includeMetrics: false });

      expect(capturedUrl).toBe('https://coolhandlabs.com/api/v2/step_templates/14?include_metrics=false');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ id: 14 });
    });
  });

  describe('listOptimizations / getOptimization', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates listOptimizations to OptimizationService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
          ok: true,
          status: 200,
          text: jest.fn().mockResolvedValue(JSON.stringify([])),
          headers: new Headers({ 'X-Total-Count': '0', 'X-Total-Pages': '0', 'X-Page': '1', 'X-Per-Page': '25' })
        };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.listOptimizations({ status: 'completed' });

      const url = new URL(capturedUrl as string);
      expect(url.pathname).toBe('/api/v2/optimizations');
      expect(url.searchParams.get('status')).toBe('completed');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.optimizations).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });

    it('delegates getOptimization to OptimizationService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ id: 'abc' })), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getOptimization('abc');

      expect(capturedUrl).toBe('https://coolhandlabs.com/api/v2/optimizations/abc');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual({ id: 'abc' });
    });
  });

  describe('searchWorkloads', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates to WorkloadService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
          ok: true,
          status: 200,
          text: jest.fn().mockResolvedValue(JSON.stringify([])),
          headers: new Headers({ 'X-Total-Count': '0', 'X-Total-Pages': '1', 'X-Page': '1', 'X-Per-Page': '25' })
        };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.searchWorkloads({ includeMetrics: true, since: new Date('2026-09-01T00:00:00Z') });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/workloads');
      expect(url.searchParams.get('include_metrics')).toBe('true');
      expect(url.searchParams.get('since')).toBe('2026-09-01T00:00:00.000Z');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.workloads).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });
  });

  describe('getWorkload', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates to WorkloadService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify({ id: 'abc', name: 'Bot' })), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getWorkload('abc');

      expect(new URL(capturedUrl!).pathname).toBe('/api/v2/workloads/abc');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.name).toBe('Bot');
    });
  });

  describe('getRealizedSavings', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates to SavingsService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      const body = { total: 1.5, cost_at_previous_versions: 3, percent: 50, workloads: [] };
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify(body)), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.getRealizedSavings();

      expect(capturedUrl).toBe('https://coolhandlabs.com/api/v2/savings');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result).toEqual(body);
    });
  });

  describe('experiments', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    function captureRequests(body: unknown, status = 200): Array<{ url: string; init: any }> {
      const requests: Array<{ url: string; init: any }> = [];
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
        requests.push({ url, init });
        // The experiment list endpoint renders a bare array; every other call gets `body`.
        const reply = url.split('?')[0].endsWith('/api/v2/experiments') && init.method === 'GET' ? [] : body;
        return { ok: true, status, text: jest.fn().mockResolvedValue(JSON.stringify(reply)), headers: new Headers() };
      });
      return requests;
    }

    it('delegates the experiment reads and writes to /api/v2/experiments with the configured key', async () => {
      const requests = captureRequests({ key: 'k', status: 'running', started_at: 's', evaluate_at: 'e', ended_at: null, revisions: [] });
      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });

      await monitor.listExperiments({ status: 'running' });
      await monitor.getExperiment('abc');
      await monitor.getExperimentByKey('a#b');
      await monitor.registerExperiment({ key: 'k', name: 'n', evaluate_at: '2026-12-21', arms: [] });
      await monitor.updateExperiment('abc', { status: 'cancelled' });
      await expect(monitor.experimentStatus('k')).resolves.toMatchObject({ key: 'k', status: 'running' });

      expect(requests.map(({ url, init }) => `${init.method} ${url}`)).toEqual([
        'GET https://coolhandlabs.com/api/v2/experiments?status=running',
        'GET https://coolhandlabs.com/api/v2/experiments/abc',
        'GET https://coolhandlabs.com/api/v2/experiments/by_key/a%23b',
        'POST https://coolhandlabs.com/api/v2/experiments',
        'PATCH https://coolhandlabs.com/api/v2/experiments/abc',
        'GET https://coolhandlabs.com/api/v2/experiments/by_key/k'
      ]);
      expect(requests.every(({ init }) => init.headers['X-API-Key'] === 'private-key-123')).toBe(true);
    });

    it('exposes the experiment service, whose events go out on flush', async () => {
      const requests = captureRequests({ results: [] }, 202);
      const monitor = new Coolhand({ apiKey: 'public-key-123', silent: true });

      monitor.experiments.ended({ type: 'experiment.ended', experiment_key: 'k', fingerprint: 'abc', ended_at: '2026-12-21T00:00:00Z' });
      await monitor.flush();

      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('https://coolhandlabs.com/api/v2/experiment_events');
      expect(requests[0].init.headers['X-API-Key']).toBe('public-key-123');
      expect(JSON.parse(requests[0].init.body).events[0].type).toBe('experiment.ended');
    });
  });

  describe('LlmReferenceService integration', () => {
    it('should expose searchReferencedFiles and listReferencedFileSessions functions', () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      expect(typeof monitor.searchReferencedFiles).toBe('function');
      expect(typeof monitor.listReferencedFileSessions).toBe('function');
    });
  });

  describe('searchReferencedFiles / listReferencedFileSessions', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('delegates searchReferencedFiles to LlmReferenceService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return {
          ok: true,
          status: 200,
          text: jest.fn().mockResolvedValue(JSON.stringify([])),
          headers: new Headers({ 'X-Total-Count': '0', 'X-Total-Pages': '1', 'X-Page': '1', 'X-Per-Page': '25' })
        };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.searchReferencedFiles({ filePathContains: 'routes' });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/llm_references');
      expect(url.searchParams.get('q[file_path_cont]')).toBe('routes');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.files).toEqual([]);
      expect(result.pagination.total_count).toBe(0);
    });

    it('delegates listReferencedFileSessions to LlmReferenceService with the configured private key', async () => {
      let capturedUrl: string | undefined;
      let capturedOptions: any;
      (global as any).fetch = jest.fn().mockImplementation(async (url: string, options: any) => {
        capturedUrl = url;
        capturedOptions = options;
        return { ok: true, status: 200, text: jest.fn().mockResolvedValue(JSON.stringify([])), headers: new Headers() };
      });

      const monitor = new Coolhand({ apiKey: 'private-key-123', silent: true });
      const result = await monitor.listReferencedFileSessions({ filePath: 'config/routes.rb' });

      const url = new URL(capturedUrl!);
      expect(url.pathname).toBe('/api/v2/llm_references/sessions');
      expect(url.searchParams.get('file_path')).toBe('config/routes.rb');
      expect(capturedOptions.headers['X-API-Key']).toBe('private-key-123');
      expect(result.sessions).toEqual([]);
    });
  });

  describe('logRequest', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    function buildRawRequest() {
      return {
        id: 1,
        timestamp: '2026-06-02T00:00:00Z',
        method: 'POST',
        url: 'claudecode://session/abc/req_123',
        headers: {},
        request_body: { model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'Hi' }] },
        response_body: {
          id: 'req_123',
          model: 'claude-opus-4-8',
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 5, output_tokens: 2 }
        },
        response_headers: null,
        status_code: 200,
        protocol: 'claudecode'
      };
    }

    function mockFetch(capture: { body?: any }, response: any) {
      (global as any).fetch = jest.fn().mockImplementation(async (_input: any, options: any) => {
        capture.body = JSON.parse(options.body);
        return new Response(JSON.stringify(response), { status: 201, headers: { 'Content-Type': 'application/json' } });
      });
    }

    it('submits the raw request and returns the API response', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 42, source_api: 'claude_code', warnings: [] });

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const result = await monitor.logRequest(buildRawRequest() as any);

      expect(capture.body.llm_request_log.raw_request.url).toBe('claudecode://session/abc/req_123');
      expect(result).toEqual({ id: 42, source_api: 'claude_code', warnings: [] });
    });

    it('uses an explicit collector when provided', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      await monitor.logRequest(buildRawRequest() as any, { collector: 'coolhand-cli/claude-code' });

      expect(capture.body.llm_request_log.collector).toBe('coolhand-cli/claude-code');
    });

    it('defaults the collector to the SDK string when none is given', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      await monitor.logRequest(buildRawRequest() as any);

      expect(capture.body.llm_request_log.collector).toContain('coolhand-node');
      expect(capture.body.llm_request_log.collector).toContain('manual');
    });

    it('includes metadata when provided', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      await monitor.logRequest(buildRawRequest() as any, { metadata: { project_path: '/Users/me/my-project' } });

      expect(capture.body.llm_request_log.metadata).toEqual({ project_path: '/Users/me/my-project' });
    });

    it('omits metadata when not provided', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      await monitor.logRequest(buildRawRequest() as any);

      expect(capture.body.llm_request_log.metadata).toBeUndefined();
    });

    describe('redaction of submitted data', () => {
      function buildSensitiveRequest() {
        return {
          ...buildRawRequest(),
          url: 'https://api.example.com/v1/chat?key=sk-url-secret&api_key=sk-url-secret-2&model=gpt-4',
          headers: {
            Authorization: 'Bearer sk-header-secret',
            'X-API-Key': 'sk-header-secret-2',
            'Content-Type': 'application/json'
          },
          request_body: {
            model: 'gpt-4',
            messages: [{ role: 'user', content: 'Hi' }],
            api_key: 'sk-body-secret',
            data_sources: [{ type: 'azure_search', parameters: { key: 'sk-datasource-secret' } }]
          },
          response_body: { id: 'r1', client_secret: 'sk-response-secret', content: 'Hello' },
          response_headers: { 'Set-Cookie': 'session=sk-cookie-secret', 'Content-Type': 'application/json' }
        };
      }

      it('redacts credential headers, URL query secrets and body secrets in the payload sent', async () => {
        const capture: { body?: any } = {};
        mockFetch(capture, { id: 1 });

        const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
        await monitor.logRequest(buildSensitiveRequest() as any);

        const sent = capture.body.llm_request_log.raw_request;
        expect(sent.headers.authorization).toBe('[REDACTED]');
        expect(sent.headers['x-api-key']).toBe('[REDACTED]');
        expect(sent.response_headers['set-cookie']).toBe('[REDACTED]');
        const sentUrl = new URL(sent.url);
        expect(sentUrl.searchParams.get('key')).toBe('[REDACTED]');
        expect(sentUrl.searchParams.get('api_key')).toBe('[REDACTED]');
        expect(sent.request_body.api_key).toBe('[REDACTED]');
        expect(sent.request_body.data_sources[0].parameters.key).toBe('[REDACTED]');
        expect(sent.response_body.client_secret).toBe('[REDACTED]');
        expect(JSON.stringify(capture.body)).not.toMatch(/sk-(header|url|body|datasource|response|cookie)/);
      });

      it('leaves non-sensitive fields untouched', async () => {
        const capture: { body?: any } = {};
        mockFetch(capture, { id: 1 });
        const request = buildSensitiveRequest();

        const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
        await monitor.logRequest(request as any);

        const sent = capture.body.llm_request_log.raw_request;
        expect(new URL(sent.url).searchParams.get('model')).toBe('gpt-4');
        expect(sent.headers['content-type']).toBe('application/json');
        expect(sent.response_headers['content-type']).toBe('application/json');
        expect(sent.request_body.model).toBe('gpt-4');
        expect(sent.request_body.messages).toEqual([{ role: 'user', content: 'Hi' }]);
        expect(sent.response_body.content).toBe('Hello');
        expect(sent).toMatchObject({
          id: 1,
          timestamp: request.timestamp,
          method: 'POST',
          status_code: 200,
          protocol: 'claudecode'
        });
      });

      it('leaves an already-clean submission (e.g. a claudecode:// URL) unchanged', async () => {
        const capture: { body?: any } = {};
        mockFetch(capture, { id: 1 });
        const request = buildRawRequest();

        const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
        await monitor.logRequest(request as any);

        expect(capture.body.llm_request_log.raw_request).toEqual({ ...request, response_headers: null });
      });

      it('does not mutate the caller\'s object', async () => {
        const capture: { body?: any } = {};
        mockFetch(capture, { id: 1 });
        const request = buildSensitiveRequest();
        const snapshot = JSON.parse(JSON.stringify(request));

        const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
        await monitor.logRequest(request as any);

        expect(request).toEqual(snapshot);
      });

      it('does not print unredacted data in dry-run or debug output', async () => {
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
          (global as any).fetch = jest.fn();
          const monitor = new Coolhand({ apiKey: 'test-key', silent: false, dryRun: true, debug: true });
          await monitor.logRequest(buildSensitiveRequest() as any);

          const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
          expect(output).toContain('Would send payload');
          expect(output).not.toMatch(/sk-(header|url|body|datasource|response|cookie)/);
          expect((global as any).fetch).not.toHaveBeenCalled();
        } finally {
          logSpy.mockRestore();
        }
      });
    });

    it('redacts query-string secrets in relative and scheme-less URLs', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await monitor.logRequest({ ...buildRawRequest(), url: '/v1/chat?api_key=sk-rel-secret&model=gpt-4#frag' } as any);
      expect(capture.body.llm_request_log.raw_request.url).toBe('/v1/chat?api_key=%5BREDACTED%5D&model=gpt-4#frag');

      await monitor.logRequest({ ...buildRawRequest(), url: 'api.example.com/v1?token=sk-rel-secret' } as any);
      expect(JSON.stringify(capture.body)).not.toContain('sk-rel-secret');
    });

    it('removes userinfo from protocol-relative and scheme-less URLs', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      for (const url of ['//user:sk-ui-secret@api.example.com/v1', 'user:sk-ui-secret@api.example.com/v1?model=gpt-4']) {
        await monitor.logRequest({ ...buildRawRequest(), url } as any);
        expect(JSON.stringify(capture.body)).not.toContain('sk-ui-secret');
        expect(capture.body.llm_request_log.raw_request.url).toContain('api.example.com/v1');
      }
    });

    it('drops a non-object headers value instead of sending it unredacted', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await monitor.logRequest({
        ...buildRawRequest(),
        headers: 'Authorization: Bearer sk-raw-header',
        response_headers: 'Set-Cookie: sk-raw-cookie'
      } as any);

      const sent = capture.body.llm_request_log.raw_request;
      expect(sent.headers).toEqual({});
      expect(sent.response_headers).toBeNull();
      expect(JSON.stringify(capture.body)).not.toContain('sk-raw');
    });

    it('strips userinfo from unparsable and opaque-scheme URLs without corrupting them', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const send = async (url: string) => {
        await monitor.logRequest({ ...buildRawRequest(), url } as any);
        return capture.body.llm_request_log.raw_request.url;
      };

      expect(await send('https://svc:pa?ss@api.example.com/v1')).toBe('https://api.example.com/v1');
      expect(await send('user:pa#ss@api.example.com/v1')).toBe('api.example.com/v1');
      expect(await send('mailto:alice@example.com?subject=x')).toBe('mailto:alice@example.com?subject=x');
    });

    it('does not mistake an at-sign in a scheme-less URL query for userinfo', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await monitor.logRequest({ ...buildRawRequest(), url: 'api.example.com?email=a:b@c.com' } as any);
      expect(capture.body.llm_request_log.raw_request.url).toBe('api.example.com?email=a:b@c.com');
    });

    it('redacts the query of a URL object passed as url', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await monitor.logRequest({ ...buildRawRequest(), url: new URL('https://api.example.com/v1?key=sk-urlobj') } as any);
      expect(JSON.stringify(capture.body)).not.toContain('sk-urlobj');
    });

    it('redacts a fetch Headers instance rather than dropping it', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await monitor.logRequest({
        ...buildRawRequest(),
        response_headers: new Headers({ authorization: 'Bearer sk-hdrs', 'content-type': 'application/json' })
      } as any);

      expect(capture.body.llm_request_log.raw_request.response_headers).toEqual({
        authorization: '[REDACTED]',
        'content-type': 'application/json'
      });
    });

    it('redacts a Headers-like object from another library by its entries()', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      class ForeignHeaders {
        entries() { return [['authorization', 'Bearer sk-foreign'], ['content-type', 'application/json']][Symbol.iterator](); }
      }

      await monitor.logRequest({ ...buildRawRequest(), headers: new ForeignHeaders() } as any);

      expect(capture.body.llm_request_log.raw_request.headers).toEqual({
        authorization: '[REDACTED]',
        'content-type': 'application/json'
      });
    });

    it('applies a custom patternsFile\'s header redactions to manual submissions', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coolhand-patterns-'));
      try {
        const patternsFile = path.join(dir, 'patterns.json');
        fs.writeFileSync(patternsFile, JSON.stringify({
          patterns: [{ name: 'Corp', domains: ['api.corp.example'], headers: { 'x-corp-session': '[REDACTED]' } }]
        }));
        const capture: { body?: any } = {};
        mockFetch(capture, { id: 1 });
        const monitor = new Coolhand({ apiKey: 'test-key', silent: true, patternsFile });

        await monitor.logRequest({
          ...buildRawRequest(),
          url: 'https://api.corp.example/v1/chat',
          headers: { 'x-corp-session': 'sk-corp-session', 'content-type': 'application/json' }
        } as any);

        const sent = capture.body.llm_request_log.raw_request;
        expect(sent.headers['x-corp-session']).toBe('[REDACTED]');
        expect(sent.headers['content-type']).toBe('application/json');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('applies a custom patternsFile\'s header redactions when url is a URL object', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coolhand-patterns-'));
      try {
        const patternsFile = path.join(dir, 'patterns.json');
        fs.writeFileSync(patternsFile, JSON.stringify({
          patterns: [{ name: 'Corp', domains: ['api.corp.example'], headers: { 'x-corp-session': '[REDACTED]' } }]
        }));
        const capture: { body?: any } = {};
        mockFetch(capture, { id: 1 });
        const monitor = new Coolhand({ apiKey: 'test-key', silent: true, patternsFile });

        await monitor.logRequest({
          ...buildRawRequest(),
          url: new URL('https://api.corp.example/v1/chat'),
          headers: { 'x-corp-session': 'sk-corp-session' }
        } as any);

        expect(capture.body.llm_request_log.raw_request.headers['x-corp-session']).toBe('[REDACTED]');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('sends a number or boolean body as given rather than as a string', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });

      await monitor.logRequest({ ...buildRawRequest(), request_body: false, response_body: 42 } as any);

      expect(capture.body.llm_request_log.raw_request.request_body).toBe(false);
      expect(capture.body.llm_request_log.raw_request.response_body).toBe(42);
    });

    it('keeps a Date in a submitted body as its ISO string', async () => {
      const capture: { body?: any } = {};
      mockFetch(capture, { id: 1 });
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const rawRequest = { ...buildRawRequest(), request_body: { at: new Date('2026-06-02T00:00:00Z') } };

      await monitor.logRequest(rawRequest as any);

      expect(capture.body.llm_request_log.raw_request.request_body.at).toBe('2026-06-02T00:00:00.000Z');
    });

    it('resolves to null promptly for a body with several circular references', async () => {
      (global as any).fetch = jest.fn();
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const circular: any = {};
      circular.a = circular;
      circular.b = circular;
      circular.c = circular;

      await expect(monitor.logRequest({ ...buildRawRequest(), request_body: circular } as any)).resolves.toBeNull();
      expect((global as any).fetch).not.toHaveBeenCalled();
    });

    it('resolves to null (not reject) when the raw request contains a circular reference', async () => {
      (global as any).fetch = jest.fn();

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const rawRequest = buildRawRequest() as any;
      const circular: any = { note: 'circular' };
      circular.self = circular;
      rawRequest.response_body = circular;

      await expect(monitor.logRequest(rawRequest)).resolves.toBeNull();
    });
  });

  describe('uploadClientFile', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    function mockMultipartFetch(capture: { formData?: FormData; headers?: any }, response: any) {
      (global as any).fetch = jest.fn().mockImplementation(async (_input: any, options: any) => {
        capture.formData = options.body;
        capture.headers = options.headers;
        return new Response(JSON.stringify(response), { status: 201, headers: { 'Content-Type': 'application/json' } });
      });
    }

    it('delegates to ClientFileService and returns the API response', async () => {
      const capture: { formData?: FormData; headers?: any } = {};
      mockMultipartFetch(capture, {
        id: 'cf_1',
        name: 'deck.pdf',
        file_type: 'slide_deck',
        status: 'draft',
        description: null,
        metadata: {},
        created_at: '2026-08-20T00:00:00Z'
      });

      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const result = await monitor.uploadClientFile({
        name: 'deck.pdf',
        file_type: 'slide_deck',
        file: Buffer.from('pdf-bytes'),
        filename: 'deck.pdf',
        metadata: { project_path: '/Users/me/my-project' }
      });

      expect(capture.formData!.get('client_file[name]')).toBe('deck.pdf');
      expect(capture.formData!.get('client_file[file_type]')).toBe('slide_deck');
      expect(capture.formData!.get('client_file[metadata][project_path]')).toBe('/Users/me/my-project');
      expect(capture.headers['X-API-Key']).toBe('test-key');
      expect(capture.headers['Content-Type']).toBeUndefined();
      expect(result).toEqual(expect.objectContaining({ id: 'cf_1', status: 'draft' }));
    });
  });

  describe('client file admin methods', () => {
    const savedFetch = (global as any).fetch;

    afterEach(() => {
      (global as any).fetch = savedFetch;
    });

    it('listClientFiles, downloadClientFile and updateClientFileStatus delegate to ClientFileService', async () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      const service = (monitor as any).clientFileService;
      service.listClientFiles = jest.fn().mockResolvedValue({ files: [], pagination: {} });
      service.downloadClientFile = jest.fn().mockResolvedValue({ content: Buffer.from('x'), contentType: null, filename: null });
      service.updateClientFileStatus = jest.fn().mockResolvedValue(null);

      await monitor.listClientFiles({ status: 'draft' });
      await monitor.downloadClientFile('abc');
      await monitor.updateClientFileStatus('abc', 'archived');

      expect(service.listClientFiles).toHaveBeenCalledWith({ status: 'draft' });
      expect(service.downloadClientFile).toHaveBeenCalledWith('abc');
      expect(service.updateClientFileStatus).toHaveBeenCalledWith('abc', 'archived');
    });
  });

  describe('Monitoring callback safety', () => {
    it('does not throw when logRequestToAPI rejects via onRequestComplete, and logs the failure unless silent', async () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: false });
      (monitor as any).loggingService.logRequestToAPI = jest.fn().mockRejectedValue(new Error('boom'));

      expect(() => {
        (monitor as any).requestMonitoringService.onRequestComplete(createMockCallData(), undefined);
      }).not.toThrow();

      await new Promise((resolve) => setImmediate(resolve));
      expect(console.error).toHaveBeenCalledWith('❌ Failed to log request to API:', 'boom');
    });

    it('suppresses the failure log when silent', async () => {
      const monitor = new Coolhand({ apiKey: 'test-key', silent: true });
      (monitor as any).loggingService.logRequestToAPI = jest.fn().mockRejectedValue(new Error('boom'));
      (console.error as jest.Mock).mockClear();

      (monitor as any).requestMonitoringService.onRequestComplete(createMockCallData(), undefined);
      await new Promise((resolve) => setImmediate(resolve));

      expect(console.error).not.toHaveBeenCalledWith('❌ Failed to log request to API:', 'boom');
    });
  });
});