import { ClientFileService } from '../src/services/ClientFileService';
import { ExperimentService } from '../src/services/ExperimentService';
import { HelpCenterDocsService } from '../src/services/HelpCenterDocsService';
import { LlmReferenceService } from '../src/services/LlmReferenceService';
import { LoggingService } from '../src/services/LoggingService';
import { ModelCatalogService } from '../src/services/ModelCatalogService';
import { OptimizationService } from '../src/services/OptimizationService';
import { StepTemplateService } from '../src/services/StepTemplateService';
import { TemplateService } from '../src/services/TemplateService';
import { WorkloadService } from '../src/services/WorkloadService';

const originalFetch = (global as any).fetch;

function mockBody(text: string): void {
  (global as any).fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: jest.fn().mockResolvedValue(text),
    headers: new Headers()
  });
}

const config = { apiKey: 'private-key-123', silent: true };

// Every read that expects a bare JSON array on the wire. A 200 whose body parses to something else
// (an error envelope object) must be a descriptive Error, not a mistyped value or a raw TypeError.
const arrayReads: Array<[string, string, () => Promise<unknown>]> = [
  ['ClientFileService#listClientFiles', 'Client file', () => new ClientFileService(config).listClientFiles()],
  ['ExperimentService#listExperiments', 'Experiment', () => new ExperimentService(config).listExperiments()],
  ['HelpCenterDocsService#searchHelpArticles', 'Help center', () => new HelpCenterDocsService({ apiKey: 'k' }).searchHelpArticles()],
  ['HelpCenterDocsService#listHelpCategories', 'Help center', () => new HelpCenterDocsService({ apiKey: 'k' }).listHelpCategories()],
  ['LlmReferenceService#searchReferencedFiles', 'Referenced file', () => new LlmReferenceService(config).searchReferencedFiles()],
  ['LlmReferenceService#listReferencedFileSessions', 'Referenced file session', () => new LlmReferenceService(config).listReferencedFileSessions({ filePath: 'a.ts' })],
  ['LoggingService#searchLogs', 'Log', () => new LoggingService(config).searchLogs()],
  ['ModelCatalogService#searchModels', 'Model catalog', () => new ModelCatalogService({ apiKey: 'k' }).searchModels()],
  ['OptimizationService#listOptimizations', 'Optimization', () => new OptimizationService(config).listOptimizations()],
  ['StepTemplateService#listStepTemplates', 'Step template', () => new StepTemplateService(config).listStepTemplates()],
  ['TemplateService#searchTemplates', 'Template', () => new TemplateService(config).searchTemplates()],
  ['WorkloadService#searchWorkloads', 'Workload', () => new WorkloadService(config).searchWorkloads()]
];

describe('list reads reject a response body that is not a JSON array', () => {
  afterEach(() => {
    (global as any).fetch = originalFetch;
  });

  describe.each(arrayReads)('%s', (_name, noun, call) => {
    it.each([
      ['an object', '{"error":"boom"}'],
      ['an object with a length', '{"length":3}'],
      ['a string', '"oops"'],
      ['a number', '7'],
      ['null', 'null']
    ])('throws a descriptive Error for %s', async (_label, text) => {
      mockBody(text);
      await expect(call()).rejects.toThrow(new RegExp(`^${noun} response was not a JSON (array|object)`));
    });

    it('still accepts an empty array', async () => {
      mockBody('[]');
      await expect(call()).resolves.toBeDefined();
    });
  });

  it('names the array expectation when the body is an object', async () => {
    mockBody('{"error":"boom"}');
    await expect(new WorkloadService(config).searchWorkloads()).rejects.toThrow('Workload response was not a JSON array');
  });
});
