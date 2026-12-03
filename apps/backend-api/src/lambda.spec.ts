import { handler } from './lambda';

describe('Lambda handler', () => {
  it('declares no callback parameter, which the Node.js 24 runtime rejects', () => {
    expect(handler.length).toBeLessThan(3);
  });
});
