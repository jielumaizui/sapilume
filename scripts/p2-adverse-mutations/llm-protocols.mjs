const client = 'apps/core/src/adapters/remote-model/llm-json-client.ts';
const suite = 'src/adapters/remote-model/llm-json-client.test.ts';

export const mutations = [
  {
    name: 'Responses uses input instead of Chat messages',
    target: client,
    search: 'input: messages,',
    replacement: 'messages,',
    suite,
    testNamePattern: 'uses only the selected protocol',
  },
  {
    name: 'Messages uses the selected protocol authentication',
    target: client,
    search: "authentication: protocol === 'ANTHROPIC_MESSAGES' ? 'anthropic' : 'bearer'",
    replacement: "authentication: 'bearer'",
    suite,
    testNamePattern: 'uses only the selected protocol',
  },
  {
    name: 'JSON prompt includes the complete canonical schema',
    target: client,
    search: 'JSON.stringify(request.schema.schema)',
    replacement: "'{}'",
    suite,
    testNamePattern: 'uses only the selected protocol',
  },
  {
    name: 'Responses disables provider persistence',
    target: client,
    search: 'store: false,',
    replacement: 'store: true,',
    suite,
    testNamePattern: 'uses only the selected protocol',
  },
  {
    name: 'Anthropic usage includes cache creation and reads',
    target: 'apps/core/src/adapters/remote-model/remote-model-transport.ts',
    search: '(input as number) + (cached as number) + (created as number)',
    replacement: '(input as number)',
    suite,
    testNamePattern: 'uses only the selected protocol',
  },
  {
    name: 'Evidence Answer still rejects multiple answer choices',
    target: 'apps/core/src/adapters/remote-model/evidence-answer-json-adapter.ts',
    search: 'if (envelope.responseCount !== 1)',
    replacement: 'if (false)',
    suite: 'src/adapters/remote-model/evidence-answer-json-adapter.test.ts',
    testNamePattern: 'rejects multiple answer choices',
  },
];
