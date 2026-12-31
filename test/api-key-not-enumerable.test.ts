import { inspect } from 'util';
import { Coolhand } from '../src/index';
import { LoggingService } from '../src/services/LoggingService';
import { FeedbackService } from '../src/services/FeedbackService';
import { TemplateService } from '../src/services/TemplateService';
import { StepTemplateService } from '../src/services/StepTemplateService';
import { WorkloadService } from '../src/services/WorkloadService';
import { SavingsService } from '../src/services/SavingsService';
import { ClientFileService } from '../src/services/ClientFileService';
import { LlmReferenceService } from '../src/services/LlmReferenceService';
import { HelpCenterDocsService } from '../src/services/HelpCenterDocsService';
import { OptimizationService } from '../src/services/OptimizationService';
import { ModelCatalogService } from '../src/services/ModelCatalogService';
import { OptimizationFeedbackLinkService } from '../src/services/OptimizationFeedbackLinkService';
import { ExperimentService } from '../src/services/ExperimentService';
import { ExperimentEventService } from '../src/services/ExperimentEventService';
import { ApprenticeComparisonService } from '../src/services/ApprenticeComparisonService';
import { McpService } from '../src/services/McpService';

const KEY = 'sk-ant-SECRET-KEY-123';
const config = { apiKey: KEY, silent: true };

const services: Array<[string, () => object]> = [
  ['LoggingService', () => new LoggingService(config)],
  ['FeedbackService', () => new FeedbackService(config)],
  ['TemplateService', () => new TemplateService(config)],
  ['StepTemplateService', () => new StepTemplateService(config)],
  ['WorkloadService', () => new WorkloadService(config)],
  ['SavingsService', () => new SavingsService(config)],
  ['ClientFileService', () => new ClientFileService(config)],
  ['LlmReferenceService', () => new LlmReferenceService(config)],
  ['HelpCenterDocsService', () => new HelpCenterDocsService(config)],
  ['OptimizationService', () => new OptimizationService(config)],
  ['ModelCatalogService', () => new ModelCatalogService(config)],
  ['OptimizationFeedbackLinkService', () => new OptimizationFeedbackLinkService(config)],
  ['ExperimentService', () => new ExperimentService(config)],
  ['ExperimentEventService', () => new ExperimentEventService(config)],
  ['ApprenticeComparisonService', () => new ApprenticeComparisonService(config)],
  ['McpService', () => new McpService(config)],
  ['Coolhand', () => new Coolhand(config)],
];

describe('the API key is not exposed by ordinary serialization or inspection', () => {
  it.each(services)('%s', (_name, make) => {
    const instance = make();
    expect(JSON.stringify(instance)).not.toContain(KEY);
    expect(inspect(instance, { depth: null })).not.toContain(KEY);
    expect(inspect({ nested: instance }, { depth: null })).not.toContain(KEY);
    expect(JSON.stringify({ ...instance })).not.toContain(KEY);
    expect(Object.keys(instance)).not.toContain('apiKey');
    // Coolhand holds no key itself; every service must hold it as a non-enumerable own property.
    if (!(instance instanceof Coolhand)) {
      expect(Object.getOwnPropertyDescriptor(instance, 'apiKey')).toMatchObject({ value: KEY, enumerable: false });
    }
    expect(Object.values(instance).some((v) => v === KEY)).toBe(false);
    expect(Object.entries(Object.assign({}, instance)).some(([k]) => k === 'apiKey')).toBe(false);
  });

  it('Coolhand does not leak the key through the services it holds', () => {
    const coolhand = new Coolhand(config);
    expect(inspect(coolhand, { depth: null, getters: true })).not.toContain(KEY);
    expect(JSON.stringify(coolhand)).not.toContain(KEY);
  });
});

describe('the non-enumerable key is still used for requests', () => {
  const originalFetch = (global as any).fetch;
  afterEach(() => {
    (global as any).fetch = originalFetch;
  });

  it('requests still send X-API-Key', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => '{}',
      json: async () => ({}),
    });
    (global as any).fetch = fetchMock;

    const feedback = new FeedbackService(config);
    await feedback.createFeedback({ llm_request_log_id: 1, like: true });

    expect(fetchMock).toHaveBeenCalled();
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers['X-API-Key']).toBe(KEY);
  });
});
