import { isValidOrigin } from '../shared/origin';

/** Clé de `storage.local` : hors du préfixe `vault:`, le coffre l'ignore. */
export const AUTO_APPROVE_KEY = 'auto-approve';

/** Même port clé/valeur que le coffre (ExtensionVaultStorage sur `storage.local`). */
interface KeyValue {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

/**
 * Origines pour lesquelles l'utilisateur a coché « Toujours autoriser » dans la fenêtre de l'extension : leurs `load`
 * (enregistrement sans PIN) rendent DK sans ouvrir de fenêtre. Jamais `create` : remplacer une clé demande toujours
 * l'accord. Se retire depuis la page des réglages. Relu à chaque appel : le worker peut être tué à tout instant.
 */
export class AutoApproveStore {
  constructor(private readonly kv: KeyValue) {}

  async list(): Promise<string[]> {
    const raw = await this.kv.get(AUTO_APPROVE_KEY);
    return Array.isArray(raw) ? [...new Set(raw.filter((o): o is string => isValidOrigin(o)))] : [];
  }

  async has(origin: string): Promise<boolean> {
    return (await this.list()).includes(origin);
  }

  async add(origin: string): Promise<void> {
    if (!isValidOrigin(origin)) return;
    const list = await this.list();
    if (!list.includes(origin)) await this.kv.set(AUTO_APPROVE_KEY, [...list, origin]);
  }

  async remove(origin: string): Promise<void> {
    const list = await this.list();
    if (list.includes(origin)) await this.kv.set(AUTO_APPROVE_KEY, list.filter((o) => o !== origin));
  }
}
