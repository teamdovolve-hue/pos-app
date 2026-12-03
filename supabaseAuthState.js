import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

const AUTH_TABLE = 'whatsapp_auth';

function serializeJson(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function reviveJson(value) {
  if (value === null || value === undefined) return null;
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
}

function sanitizeKeyId(rawKey) {
  return String(rawKey).replace(/\//g, '__').replace(/:/g, '-');
}

/**
 * Baileys AuthenticationState persisted in Supabase `public.whatsapp_auth`.
 * Ensures Render free-tier sleep/restarts never lose WhatsApp session state.
 */
export async function useSupabaseAuthState(supabase) {
  let writeChain = Promise.resolve();

  const enqueue = (task) => {
    const next = writeChain.then(task, task);
    writeChain = next.catch(() => {});
    return next;
  };

  const readOne = async (id) => {
    const { data, error } = await supabase
      .from(AUTH_TABLE)
      .select('data')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`[whatsapp_auth] Failed reading ${id}: ${error.message}`);
    }
    return data ? reviveJson(data.data) : null;
  };

  const writeOne = async (id, value) => {
    return enqueue(async () => {
      const { error } = await supabase.from(AUTH_TABLE).upsert(
        {
          id,
          data: serializeJson(value),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );
      if (error) {
        throw new Error(`[whatsapp_auth] Failed writing ${id}: ${error.message}`);
      }
    });
  };

  const creds = (await readOne('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          if (!Array.isArray(ids) || ids.length === 0) {
            return result;
          }

          const idMap = new Map();
          const dbIds = ids.map((id) => {
            const dbId = sanitizeKeyId(`${type}-${id}`);
            idMap.set(dbId, id);
            return dbId;
          });

          const { data, error } = await supabase
            .from(AUTH_TABLE)
            .select('id, data')
            .in('id', dbIds);

          if (error) {
            throw new Error(
              `[whatsapp_auth] Failed batch reading ${type}: ${error.message}`
            );
          }

          for (const row of data ?? []) {
            const originalId = idMap.get(row.id);
            if (!originalId) continue;
            let value = reviveJson(row.data);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            result[originalId] = value;
          }

          return result;
        },

        set: async (data) => {
          const toUpsert = [];
          const toDelete = [];
          const nowIso = new Date().toISOString();

          for (const category of Object.keys(data)) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const value = entries[id];
              const dbId = sanitizeKeyId(`${category}-${id}`);
              if (value) {
                toUpsert.push({
                  id: dbId,
                  data: serializeJson(value),
                  updated_at: nowIso,
                });
              } else {
                toDelete.push(dbId);
              }
            }
          }

          await enqueue(async () => {
            if (toUpsert.length > 0) {
              const { error } = await supabase
                .from(AUTH_TABLE)
                .upsert(toUpsert, { onConflict: 'id' });
              if (error) {
                throw new Error(
                  `[whatsapp_auth] Failed batch upserting keys: ${error.message}`
                );
              }
            }

            if (toDelete.length > 0) {
              const { error } = await supabase
                .from(AUTH_TABLE)
                .delete()
                .in('id', toDelete);
              if (error) {
                throw new Error(
                  `[whatsapp_auth] Failed deleting keys: ${error.message}`
                );
              }
            }
          });
        },
      },
    },

    saveCreds: async () => {
      await writeOne('creds', creds);
    },

    clearAll: async () => {
      await enqueue(async () => {
        const { error } = await supabase
          .from(AUTH_TABLE)
          .delete()
          .neq('id', '__never__');
        if (error) {
          throw new Error(
            `[whatsapp_auth] Failed clearing auth state: ${error.message}`
          );
        }
      });
    },
  };
}
