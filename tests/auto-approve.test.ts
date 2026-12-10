import { describe, expect, test } from 'bun:test';
import { AUTO_APPROVE_KEY, AutoApproveStore } from '../src/background/autoApprove';
import type { PromptInfo } from '../src/background/prompt';
import { OptionsModel, type OptionsBackend } from '../src/ui/options/model';
import { PromptController, type PromptView } from '../src/ui/prompt/controller';
import { createPromptView } from '../src/ui/prompt/view';
import { makeBackground, optionsSender, pageSender, until } from './helpers/bgFixtures';
import { asEl, buttonByText, fakeDoc, type FakeElement } from './helpers/fakeDom';
import { DEVICE, MemoryStorage, ORIGIN, OTHER_ORIGIN, PIN, seedLegacy } from './helpers/vaultFixtures';

describe('AutoApproveStore', () => {
  test('ajout, lecture, retrait ; origines invalides ou altérées ignorées', async () => {
    const kv = new MemoryStorage();
    const store = new AutoApproveStore(kv);
    expect(await store.list()).toEqual([]);
    await store.add(ORIGIN);
    await store.add(ORIGIN);
    await store.add('javascript:alert(1)');
    expect(await store.list()).toEqual([ORIGIN]);
    expect(await store.has(OTHER_ORIGIN)).toBe(false);
    await kv.set(AUTO_APPROVE_KEY, [ORIGIN, 42, 'pas une origine']);
    expect(await store.list()).toEqual([ORIGIN]);
    await store.remove(ORIGIN);
    expect(await store.has(ORIGIN)).toBe(false);
  });
});

describe('worker : « Toujours autoriser »', () => {
  test('case cochée sur un load : les load suivants de cette origine rendent DK sans fenêtre', async () => {
    const bg = makeBackground();
    const created = await bg.promptFlow('create');
    const first = await bg.promptFlow('load', null, ORIGIN, DEVICE, true);
    expect(first.submit).toEqual({ ok: true });
    expect(await bg.autoApprove.list()).toEqual([ORIGIN]);

    const opened = bg.host.opened.length;
    const again = (await bg.router.handle(bg.vaultMsg('load', { deviceId: DEVICE }), pageSender())) as any;
    expect(again.result.dk).toBe(created.response.result.dk);
    expect(bg.host.opened.length).toBe(opened);
    // Le coffre ignore la clé de réglage rangée à côté de ses enregistrements.
    expect((await bg.vault.list()).map((e) => e.deviceId)).toEqual([DEVICE]);
  });

  test('case non cochée : rien n\'est retenu, la fenêtre revient', async () => {
    const bg = makeBackground();
    await bg.promptFlow('create');
    await bg.promptFlow('load');
    expect(await bg.autoApprove.list()).toEqual([]);
    const second = await bg.promptFlow('load');
    expect(second.submit).toEqual({ ok: true });
    expect(bg.host.opened).toHaveLength(3);
  });

  test('jamais pour create : la case n\'est pas proposée, et une demande de mémorisation est ignorée', async () => {
    const bg = makeBackground();
    const done = bg.router.handle(bg.vaultMsg('create', { deviceId: DEVICE }), pageSender()) as Promise<unknown>;
    await until(() => bg.host.opened.length === 1);
    expect(bg.prompts.hello(bg.host.sessionId)?.canRemember).toBe(false);
    await bg.prompts.submit(bg.host.sessionId, null, true);
    await done;
    expect(await bg.autoApprove.list()).toEqual([]);

    // Même avec l'origine mémorisée, create ouvre toujours la fenêtre (remplacer une clé demande l'accord).
    await bg.autoApprove.add(ORIGIN);
    const replace = await bg.promptFlow('create');
    expect(replace.submit).toEqual({ ok: true });
    expect(bg.host.opened).toHaveLength(2);
  });

  test('ancien enregistrement à PIN : pas de case, et le PIN reste demandé même si l\'origine est mémorisée', async () => {
    const bg = makeBackground();
    await seedLegacy(bg.storage, bg.secret);
    await bg.autoApprove.add(ORIGIN);
    const done = bg.router.handle(bg.vaultMsg('load', { deviceId: DEVICE }), pageSender()) as Promise<unknown>;
    await until(() => bg.host.opened.length === 1);
    expect(bg.prompts.hello(bg.host.sessionId)).toMatchObject({ needsPin: true, canRemember: false });
    expect(await bg.prompts.submit(bg.host.sessionId, PIN)).toEqual({ ok: true });
    await done;
  });

  test('limité à l\'origine mémorisée : une autre origine passe toujours par la fenêtre', async () => {
    const bg = makeBackground();
    await bg.promptFlow('create', null, OTHER_ORIGIN);
    await bg.autoApprove.add(ORIGIN);
    const r = await bg.promptFlow('load', null, OTHER_ORIGIN);
    expect(r.submit).toEqual({ ok: true });
    expect(bg.host.opened).toHaveLength(2);
  });

  test('réglages : liste et retrait (pages de l\'extension seulement)', async () => {
    const bg = makeBackground();
    await bg.autoApprove.add(ORIGIN);
    const list = (await bg.router.handle({ kind: 'internal', op: 'list' }, optionsSender())) as any;
    expect(list.result.autoApproved).toEqual([ORIGIN]);

    const fromPage = (await bg.router.handle({ kind: 'internal', op: 'forgetAutoApprove', origin: ORIGIN }, pageSender())) as any;
    expect(fromPage.ok).toBe(false);
    expect(await bg.autoApprove.has(ORIGIN)).toBe(true);

    const bad = (await bg.router.handle({ kind: 'internal', op: 'forgetAutoApprove', origin: 'nope' }, optionsSender())) as any;
    expect(bad.error.code).toBe('bad-request');

    const ok = (await bg.router.handle({ kind: 'internal', op: 'forgetAutoApprove', origin: ORIGIN }, optionsSender())) as any;
    expect(ok.ok).toBe(true);
    expect(await bg.autoApprove.list()).toEqual([]);
  });
});

describe('fenêtre de l\'extension : la case', () => {
  const info = (over: Partial<PromptInfo> = {}): PromptInfo => ({
    origin: ORIGIN, mode: 'load', reason: null, replacing: false, createdAt: null, needsPin: false, canRemember: true,
    minPin: 4, maxPin: 8, expiresAt: Date.now() + 120_000, ...over,
  });

  function controller(i: PromptInfo) {
    const sent: { pin: string | null; remember: boolean }[] = [];
    const c = new PromptController({
      backend: {
        hello: async () => ({ ok: true, info: i }),
        ping: async () => true,
        submit: async (pin, remember) => (sent.push({ pin, remember }), { ok: true }),
        cancel: async () => undefined,
      },
      close: () => undefined,
      schedule: () => undefined,
    });
    let view!: PromptView;
    c.subscribe((v) => (view = v));
    return { c, sent, view: () => view };
  }

  test('cochée puis « Autoriser » : la mémorisation part avec l\'accord', async () => {
    const s = controller(info());
    await s.c.start();
    expect(s.view()).toMatchObject({ canRemember: true, remember: false });
    s.c.toggleRemember();
    expect(s.view().remember).toBe(true);
    await s.c.submit();
    expect(s.sent).toEqual([{ pin: null, remember: true }]);
  });

  test('non cochée : accord simple', async () => {
    const s = controller(info());
    await s.c.start();
    await s.c.submit();
    expect(s.sent).toEqual([{ pin: null, remember: false }]);
  });

  test('non proposée (create) : la case ne s\'active pas', async () => {
    const s = controller(info({ mode: 'create', canRemember: false }));
    await s.c.start();
    s.c.toggleRemember();
    expect(s.view()).toMatchObject({ canRemember: false, remember: false });
    await s.c.submit();
    expect(s.sent).toEqual([{ pin: null, remember: false }]);
  });

  test('affichage : la case n\'apparaît qu\'avec le bouton « Autoriser » quand elle est proposée', () => {
    const calls: string[] = [];
    const v = createPromptView(fakeDoc(), {
      press: () => undefined, backspace: () => undefined, clear: () => undefined, submit: () => calls.push('submit'),
      toggleRemember: () => calls.push('remember'), cancel: () => undefined, close: () => undefined,
    });
    const root = asEl(v.root);
    const row = root.findAll((e) => e.getAttribute('class') === 'remember')[0]!;
    const box = row.findAll((e) => e.tagName === 'input')[0]! as FakeElement & { checked?: boolean };
    const view: PromptView = {
      phase: 'approve', mode: 'load', origin: ORIGIN, reason: null, replacing: false, pinEntry: false, detail: null,
      title: 'Ouvrir Synco ?', hint: '', error: null, errorSeq: 0, dots: 0, slots: 4, keypadEnabled: false, canSubmit: true,
      submitLabel: 'Autoriser', canRemember: true, remember: false, remainingSeconds: 90, lockSeconds: null,
    };
    v.update(view);
    expect(row.hidden).toBe(false);
    expect(row.textContent).toContain('Toujours autoriser');
    for (const cb of box.listeners.get('change') ?? []) cb({});
    expect(calls).toEqual(['remember']);
    v.update({ ...view, remember: true });
    expect(box.checked).toBe(true);
    v.update({ ...view, canRemember: false });
    expect(row.hidden).toBe(true);
    v.update({ ...view, phase: 'enter', pinEntry: true });
    expect(row.hidden).toBe(true);
    buttonByText(root, 'Annuler'); // la fenêtre garde son bouton d'annulation
  });
});

describe('page des réglages : retirer « Toujours autoriser »', () => {
  test('le retrait est envoyé, l\'état est rafraîchi, un message le confirme', async () => {
    let auto = [ORIGIN];
    const forgotten: string[] = [];
    const b: OptionsBackend = {
      version: () => '1',
      list: async () => ({ entries: [], allowedOrigins: [ORIGIN], autoApproved: [...auto] }),
      hostAccess: async () => [{ origin: ORIGIN, granted: true }],
      remove: async () => undefined,
      forgetAutoApprove: async (o) => {
        forgotten.push(o);
        auto = auto.filter((x) => x !== o);
      },
      requestAccess: async () => true,
      broadAccess: async () => false,
      requestBroad: async () => false,
      revokeBroad: async () => false,
    };
    const m = new OptionsModel(b);
    await m.refresh();
    expect(m.current.autoApproved).toEqual([ORIGIN]);
    await m.forgetAutoApprove(ORIGIN);
    expect(forgotten).toEqual([ORIGIN]);
    expect(m.current.autoApproved).toEqual([]);
    expect(m.current.notice).toContain('redemandera');
  });
});
