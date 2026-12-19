// Deterministic constraints from the owner's words. Model output cannot relax them.
export function executorIntent(text: string) {
  const requested = new Set<string>(),
    excluded = new Set<string>();
  const mention =
    /(不要|别|禁止|不能|不允许|请勿|勿|不)?\s*(?:使用|用|交给|指定|让|改为|选择|交由|use\s+|delegate to\s+)\s*(Pi|Codex|Claude(?: Code)?|DSH|DeepSeek Harness|ZCode|Antigravity)\b/giu;
  for (const m of text.matchAll(mention)) {
    const id = m[2]?.toLowerCase().split(" ")[0];
    if (id) (m[1] ? excluded : requested).add(id);
  }
  const named = [...requested][0];
  const refs = new Set(
    [
      ...text.matchAll(
        /(?:指定模型|使用模型|用模型|模型|model)[:：=\s]+([a-z0-9_.-]+\/[a-z0-9_.:/-]+)/giu,
      ),
    ].map((m) => m[1]),
  );
  const model = [...refs][0];
  const conflict = refs.size > 1 || requested.size > 1 || (!!named && excluded.has(named));
  // These routes have no enforceable price ceiling. Do not infer zero cost.
  const limited =
    /(?:仅|只)(?:能|允许)?(?:使用|用|选)?免费(?:的)?(?:模型|执行器|代理|额度|agent)|(?:不要|禁止|不允许|不能|不得|别)(?:使用|用|调用)?(?:付费|收费|花钱|产生费用|消耗额度)|(?:模型|执行器|调用|任务|推理)(?:费用|成本|预算)(?:上限|控制在|不超过|不能超过|最多|限制为|为|[:：])?\s*[¥￥$]?\s*\d|(?:预算|费用|成本)(?:不超过|不能超过|上限|最多)\s*[¥￥$]?\s*\d|\b(?:free models? only|no paid models?)\b/iu.test(
      text,
    );
  return { named, model, conflict, limited, excluded };
}

import { agentForModel, complexCode } from "@agentherd/herder";
import type { WeixinExecutor } from "./api.ts";

// A manual command can pick a single compatible model. An ambiguous account
// choice goes back to the owner, never to the first service in the list.
export function manualExecutor(text: string, choices: WeixinExecutor[]) {
  const { named, model: specified, conflict, limited, excluded } = executorIntent(text);
  if (limited || conflict) return;
  const allowed = choices.filter(
    (c) =>
      (!specified || specified === c.model) &&
      !excluded.has(c.profile) &&
      (!named || c.profile === named),
  );
  const model =
    allowed.find((c) => c.primary)?.model ??
    (new Set(allowed.map((c) => c.model)).size === 1 ? allowed[0]?.model : undefined);
  if (!model) return;
  const profiles = allowed.filter((c) => c.model === model).map((c) => c.profile);
  const profile = named ?? agentForModel(model, profiles, complexCode(text), profiles);
  return allowed.find((c) => c.profile === profile && c.model === model);
}
