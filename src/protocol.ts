type Core = typeof import('./generated/core.js');
let core: Promise<Core> | undefined;

export function loadProtocol(): Promise<Core> {
  return core ??= import('./generated/core.js').then(async module => {
    await module.default();
    return module;
  }).catch(error => {
    core = undefined;
    throw new Error('The browser could not load the Unspool protocol module.', { cause: error });
  });
}
