const modelReturn = '  return writeInspectorDescriptor(new URLSearchParams(), descriptor).toString();';

export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Inspector keeps Source quotes across the owner read revision',
          target: 'apps/control-center/src/app/inspector/InspectorOutlet.tsx',
          search: '<InspectorPanel key={`${inspectorDescriptorIdentity(descriptor)}:${revision}`} />',
          replacement: '<InspectorPanel key={inspectorDescriptorIdentity(descriptor)} />',
          package: '@sapilume/control-center',
          suite: 'src/app/inspector/InspectorOutlet.test.tsx',
          expectedFailureTestPattern: 'removes actual Source quotes at commit on a Source revision change without remounting for a Hive update',
        },
      ]
    : []),
  {
    name: 'Inspector outlet reuses state after descriptor identity changes',
    target: 'apps/control-center/src/app/inspector/InspectorOutlet.tsx',
    search: '<InspectorPanel key={`${inspectorDescriptorIdentity(descriptor)}:${revision}`} />',
    replacement: '<InspectorPanel />',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds every Inspector state and asynchronous result to the complete descriptor identity',
  },
  {
    name: 'Inspector outlet keys state only by entity kind',
    target: 'apps/control-center/src/app/inspector/InspectorOutlet.tsx',
    search: '<InspectorPanel key={`${inspectorDescriptorIdentity(descriptor)}:${revision}`} />',
    replacement: '<InspectorPanel key={descriptor.kind} />',
    package: '@sapilume/core',
    suite: 'src/architecture/p2-platform-owner-boundaries.test.ts',
    testNamePattern: 'binds every Inspector state and asynchronous result to the complete descriptor identity',
  },
  {
    name: 'Inspector identity drops the entity kind',
    target: 'apps/control-center/src/inspector/inspector-model.ts',
    search: modelReturn,
    replacement: '  return descriptor.id;',
    package: '@sapilume/control-center',
    suite: 'src/app/inspector/inspector-model.test.ts',
    testNamePattern: 'uses the complete descriptor as a stable Inspector state lifetime',
  },
  {
    name: 'Inspector identity drops the exact Source evidence focus',
    target: 'apps/control-center/src/inspector/inspector-model.ts',
    search: modelReturn,
    replacement: '  return `${descriptor.kind}:${descriptor.id}`;',
    package: '@sapilume/control-center',
    suite: 'src/app/inspector/inspector-model.test.ts',
    testNamePattern: 'uses the complete descriptor as a stable Inspector state lifetime',
  },
  {
    name: 'Inspector identity remounts the same descriptor on every render',
    target: 'apps/control-center/src/inspector/inspector-model.ts',
    search: modelReturn,
    replacement: '  return `${writeInspectorDescriptor(new URLSearchParams(), descriptor).toString()}:${crypto.randomUUID()}`;',
    package: '@sapilume/control-center',
    suite: 'src/app/inspector/inspector-model.test.ts',
    testNamePattern: 'uses the complete descriptor as a stable Inspector state lifetime',
  },
];
