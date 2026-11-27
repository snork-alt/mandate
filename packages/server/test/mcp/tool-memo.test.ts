/** Memoized read tools: identical calls share one frozen result per generation of the stored state; a write shows in the next call. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { callTool, type ToolContext } from '../../src/mcp/define.js';
import { TOOLS } from '../../src/mcp/server.js';
import { createStorage, type Storage } from '../../src/storage/index.js';
import { DocReadService } from '../../src/storage/read.js';
import { DocViewService } from '../../src/storage/views.js';
import { cleanupTempDirs, newStore, tempDir } from '../helpers.js';

afterAll(cleanupTempDirs);

const spec = (title: string, body = 'x') => createSpecSchema.parse({ title, sections: [{ id: 's1', title: 'One', body }] });

describe('memoized read tools', () => {
  const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
  async function fixture() {
    const root = await tempDir();
    const g = await newStore(path.join(root, 'repo'));
    const storage: Storage = createStorage(g);
    const base = { storage, index: null, reads: new DocReadService(storage), views: new DocViewService(storage) };
    const ui = { ...base, principal: { kind: 'ui', user: { login: 'u', avatarUrl: '' } }, access: 'read', uiAccess: 'write' } as unknown as ToolContext;
    const agent = { ...base, clientName: 'agent-a' } as unknown as ToolContext;
    const call = async (ctx: ToolContext, name: string, args: Record<string, unknown> = {}) => {
      const r = await callTool(tool(name), args, ctx);
      if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent)}`);
      return r.structuredContent as Record<string, any>;
    };
    return { g, storage, ui, agent, call, views: base.views };
  }

  it('identical concurrent calls run once; a write is in the next result; results are frozen', async () => {
    const { storage, ui, agent, call, views } = await fixture();
    const list = vi.spyOn(views, 'list');
    const id = (await storage.specs.create(spec('Alpha'))).id;
    const all = await Promise.all(Array.from({ length: 10 }, () => call(ui, 'doc_list', { kind: 'specs' })));
    expect(list).toHaveBeenCalledTimes(1);
    expect(all.every((r) => r.items.length === 1 && r.items[0].title === 'Alpha')).toBe(true);
    expect(() => all[0]!.items.push({})).toThrow(TypeError);
    expect(() => (all[0]!.items[0].title = 'mutated')).toThrow(TypeError);
    // Another kind / other arguments: their own results.
    expect((await call(ui, 'doc_list', { kind: 'standards' })).items).toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
    // A write, then the very next read.
    await call(agent, 'spec_update_meta', { ref: `mandate://specs/${id}`, title: 'Beta' });
    expect((await call(ui, 'doc_list', { kind: 'specs' })).items[0].title).toBe('Beta');
    expect((await call(ui, 'doc_get', { kind: 'specs', id })).title).toBe('Beta');
    expect(list).toHaveBeenCalledTimes(3);
    await call(ui, 'doc_list', { kind: 'specs' });
    expect(list).toHaveBeenCalledTimes(3);
    // An outside change of the working tree is seen as well.
    const file = path.join(storage.git.dir, 'specs', `${id}.md`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Beta', 'Gamma'));
    expect((await call(ui, 'doc_list', { kind: 'specs' })).items[0].title).toBe('Gamma');
    list.mockRestore();
  });

  it('errors are not kept', async () => {
    const { storage, ui, call } = await fixture();
    const miss = await callTool(tool('doc_get'), { kind: 'specs', id: 'later' }, ui);
    expect(miss.isError).toBe(true);
    await storage.specs.create(spec('Later'));
    expect((await call(ui, 'doc_get', { kind: 'specs', id: 'later' })).title).toBe('Later');
  });

  it('claim heartbeats (runtime state) show in the next work-order list', async () => {
    const { storage, ui, call } = await fixture();
    const s = await storage.specs.create(spec('Alpha'));
    const wo = await storage.workOrderService.create({ spec: s.id, kind: 'implement', status: 'pending', sections: [{ id: 's1' }], plan: 'the plan' } as never);
    await storage.workOrderService.claim({ id: wo.id, agent: 'agent-a' });
    const claimOf = async () => ((await call(ui, 'doc_list', { kind: 'work-orders' })).items as { id: string; claim?: { heartbeatAt: string } }[]).find((w) => w.id === wo.id)?.claim;
    const before = await claimOf();
    expect(before).toBeTruthy();
    const later = new Date(Date.now() + 3600_000).toISOString();
    storage.heartbeats.set(wo.id, 'agent-a', later);
    expect((await claimOf())!.heartbeatAt).toBe(later);
  });

  it('flow_next is shared for the web UI only (an agent call depends on the agent)', async () => {
    const { storage, ui, agent, call } = await fixture();
    await storage.specs.create(spec('Alpha'));
    const lists = vi.spyOn(storage.feedbackService, 'list');
    await Promise.all([call(ui, 'flow_next'), call(ui, 'flow_next'), call(ui, 'flow_next')]);
    const once = lists.mock.calls.length;
    await call(ui, 'flow_next');
    expect(lists.mock.calls.length).toBe(once);
    await call(agent, 'flow_next');
    const afterAgent = lists.mock.calls.length;
    expect(afterAgent).toBeGreaterThan(once);
    await call(agent, 'flow_next');
    expect(lists.mock.calls.length).toBeGreaterThan(afterAgent);
    // A new request is in the UI's next result.
    const fb = await storage.feedbackService.create({ targets: ['mandate://specs/alpha/sections/s1'], kind: 'question', body: 'New request' } as never, { agent: 'tester' });
    const r = await call(ui, 'flow_next');
    expect(JSON.stringify(r.requests)).toContain(fb.id);
    lists.mockRestore();
  });

  it('MANDATE_TOOL_MEMO=0 turns the tool memo off', async () => {
    const { storage, ui, call, views } = await fixture();
    await storage.specs.create(spec('Alpha'));
    const list = vi.spyOn(views, 'list');
    process.env.MANDATE_TOOL_MEMO = '0';
    try {
      await call(ui, 'doc_list', { kind: 'specs' });
      await call(ui, 'doc_list', { kind: 'specs' });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.MANDATE_TOOL_MEMO;
      list.mockRestore();
    }
  });
});
