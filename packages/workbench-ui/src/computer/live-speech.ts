import type { ComputerLiveSubMode } from "@ramulus/core";

export const LIVE_INPUT_LIMIT = 4000;

export type LiveSpeechInput = {
  text: string;
  phase: "preview" | "final";
  mode?: ComputerLiveSubMode | undefined;
  /** Last submitted preview in this utterance, including an in-flight command. */
  previous?: string | undefined;
  /** Original interim, including any correction preceding the submitted command. */
  previousTranscript?: string | undefined;
  /** First local preview from this utterance, even after a barge-in has
   * invalidated its receipt. Used only to interpret an explicit reversal. */
  firstPreview?: string | undefined;
  /** Only the current revision with a matching accepted receipt. */
  accepted?: string | undefined;
};

export type LiveSpeechDecision = {
  action: "wait" | "submit" | "stop" | "duplicate";
  interrupt: boolean;
  text: string;
  delayMs: number;
};

// Fold recognizer formatting only. Keep internal punctuation, numbers and
// word boundaries so a different target or direction still revises the task.
function key(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[.!?。…,、;:]+$/u, "")
    .replace(/\s+/gu, " ")
    .replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, "")
    .trim();
}

const revise =
  /不[^\S\r\n]*对|说[^\S\r\n]*错(?:[^\S\r\n]*了)?|改[^\S\r\n]*[成为]|换[^\S\r\n]*成|而[^\S\r\n]*是|(?<=^|[，,。！!、\s])不(?=[，,。！!、\s]|$)|\b(?:no|actually|instead|i mean|scratch that|correction)\b/giu;
const negate =
  /不要|别(?:再|去|给|动|点|按|碰|选|开|发|删|关|滚|滑|往|向|打|操作|继续|做|改|换)|不是|不许|不用|先不|不行|不能|\b(?:do not|don['’]?t|not|never mind|nevermind)\b/iu;
const stop =
  /^(?:停|暂停|等一下|等等|等会儿?|慢着|打住|住手|等一等|别|算了|取消|不$|(?:stop|pause|wait|hold on|hold it|hang on|cancel|abort)\b|no (?:thanks|thank you|more\b.*)$)/iu;

function halted(clause: string) {
  const phrase = withoutRequest(key(clause));
  return stop.test(phrase) || negate.test(phrase);
}

function withoutRequest(text: string) {
  return text.replace(/^(?:请(?:你)?|麻烦(?:你)?|帮我|给我|先|please |(?:can|could|would) you )+/iu, "");
}

// A Standard preview uses the same real, protected instruction path as a
// final. Only admit complete low-risk commands. Unknown targets, free-form
// typing, generic Act clicks and compound instructions wait for the final.
const scroll =
  /^(?:(?:(?:向|往|朝)?[上下左右](?:滚动?|滑动?|划|翻)|(?:滚动?|滑动?|翻)(?:到|向|往)?[上下左右])(?:一下|一点儿?|一点点|点儿?|一页|一屏|一行)?|(?:滚动到|滚到|回到|滑到)(?:顶部|底部|最上面|最下面)|[上下]一页|(?:scroll (?:up|down|left|right)|swipe (?:up|down))(?: a (?:little(?: bit)?|bit)| slightly)?|scroll to (?:the )?(?:top|bottom)|(?:page|go) (?:up|down)|(?:next|previous) page)$/iu;

// SenseVoice can add politeness and 一下 after a scroll has already
// started. Match the entire command before folding them, so dictation,
// different distances and repeated actions retain their original meaning.
function intentKey(text: string) {
  const normalized = key(text);
  const command = withoutRequest(normalized).replace(/(?:吧| please)$/iu, "");
  if (!scroll.test(command)) return normalized;
  return command
    .replace(/一下$/u, "")
    .replace(/([滚滑])动/u, "$1")
    .replace(/^(?:向|往|朝)(?=[上下左右](?:滚|滑|划))/u, "");
}

export function sameLiveSpeech(left: string, right: string) {
  return intentKey(left) === intentKey(right);
}

// In “往下滚，不对，往上” the verb is already present. Only reuse a
// single short scroll actually submitted for this utterance. A direction
// alone, a different axis, a distance or an unrelated verb is insufficient.
function reverseScroll(original: string, lead: string, target: string) {
  const opposite = { 上: "下", 下: "上", 左: "右", 右: "左" } as const;
  const command = intentKey(original);
  if (!/^[上下左右][滚滑划]$/u.test(command) || command !== intentKey(lead)) return;
  const direction = opposite[command[0] as keyof typeof opposite];
  const phrase = key(target);
  if (/^(?:向|往|朝)[上下左右]$/u.test(phrase) && phrase.endsWith(direction)) return phrase + command[1];
}

// A recognizer can retreat to a partial prefix or briefly decode 一下
// as 一 or 一点. Keep the current revision until it gives us a real change.
// In particular, 一点 on a final still specifies a different distance.
function unstablePreview(target: string, prior: string, complete: boolean) {
  const fragment = key(target);
  const command = withoutRequest(fragment);
  if (!complete) {
    const submitted = key(prior);
    if (submitted.startsWith(fragment) || (command && withoutRequest(submitted).startsWith(command))) return true;
    // SenseVoice can alternate 往 and 网 and mishear the onset of 一下.
    // This fragment can only preserve an existing short scroll receipt.
    // Never normalize it into an actionable direction or a matching final.
    const dropout = /^网([上下左右])(?:([滚滑划])动?(?:一[下点]?|音)?)?$/u.exec(command);
    if (dropout) {
      const previous = intentKey(prior);
      if (
        /^[上下左右][滚滑划]$/u.test(previous) &&
        dropout[1] === previous[0] &&
        (!dropout[2] || dropout[2] === previous[1])
      )
        return true;
    }
  }
  const stem = command.replace(/一点?$/u, "");
  return stem !== command && scroll.test(stem) && sameLiveSpeech(stem, prior);
}

const navigate =
  /^(?:(?:打开|展开|显示|点(?:击|开|一下)?|进入|切换到|查看|找到|指向)(?:左上角|右上角|左边|右边)?的?(?:设置|偏好设置|菜单|主菜单|侧边栏|帮助|首页|搜索框|工具栏|导航栏|地址栏)(?:按钮|图标|页面|选项)?|返回(?:上一页)?|(?:go )?back|(?:open|show(?: me)?|expand|click(?: on)?|go to|switch to|point to|find) (?:the )?(?:settings|preferences|menu|sidebar|help|home|search box|toolbar|address bar)(?: button| icon| page| tab)?)$/iu;
const inspect =
  /^(?:[这那](?:个|里)?是什么|(?:解释|看一下|看看)(?:这里|这个|当前页面|这个窗口)|(?:菜单|设置|搜索框|工具栏)在[哪那][里儿]|what(?: is|['’]s) (?:this|that|on (?:the )?screen)|where is (?:the )?(?:menu|settings|search box|toolbar))$/iu;
const guide =
  /^(?:(?:指[向出]|标出|高亮|圈出|解释|看看|看一下|点(?:击|一下)?)(?:[左右上下](?:边|面|方|上角|下角)?的?|[这那]个|第[一二三四五六七八九十\d]+个)(?:按钮|图标|选项|标签|菜单|窗口|那个|这个)?|(?:highlight|point to|show me|explain|click) (?:the )?(?:left|right|first|second|last|this|that) (?:one|button|icon|tab|window|option))$/iu;

/**
 * Decide one recognition update without timers or Host state. The caller
 * freezes stale work immediately, even if a new submission has to wait.
 */
export function decideLiveSpeech({
  text: raw,
  phase,
  mode,
  previous,
  previousTranscript,
  firstPreview,
  accepted,
}: LiveSpeechInput): LiveSpeechDecision {
  const text = raw.trim();
  const wait: LiveSpeechDecision = { action: "wait", interrupt: false, text, delayMs: 0 };
  if (!text) return wait;
  if (text.length > LIVE_INPUT_LIMIT) return { ...wait, interrupt: true };

  // Dictated content can contain literal stops and corrections. Never
  // extract a command from it, even when the last clause looks actionable.
  const command = withoutRequest(key(text));
  const edit = /改成|改为|换成/u.exec(command);
  const lead = edit && key(command.slice(0, edit.index));
  if (
    /^(?:输入|键入|打字|写下|填写|粘贴|听写|(?:type|dictate|write|paste|enter the text)\b)/iu.test(command) ||
    (lead &&
      !halted(lead) &&
      !/(?:不对|说错了?)$/u.test(lead) &&
      !scroll.test(lead) &&
      !navigate.test(lead) &&
      !guide.test(lead))
  )
    return { ...wait, action: phase === "preview" ? "wait" : "submit", interrupt: !!(previous ?? accepted) };

  // Check the whole last clause before removing a correction marker. In
  // "do not actually scroll up", the negation applies to the replacement.
  const clauses = text
    .split(/[\n，,。!！;；、]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const last = clauses.at(-1) ?? text;
  if (halted(last)) return { ...wait, action: "stop", interrupt: true };

  // Offline STT can join a late phrase and a correction with a newline.
  // Only extract a replacement when it is a complete, independent command.
  // Recognizers may split a correction into individual Han characters.
  // Match on the original so offsets and any dictated text stay intact.
  const correction = Array.from(text.matchAll(revise)).at(-1);
  const cancelled = clauses.some(halted);
  let target = cancelled ? last : text;
  if (correction) {
    const suffix = text.slice(correction.index + correction[0].length).replace(/^[\s，,.。!！、:：?？]+/u, "");
    target = suffix || (correction[0].toLowerCase() === "instead" ? text.slice(0, correction.index).trim() : "");
    if (!target && phase === "preview" && /^(?:actually|instead|i mean|correction|改成|改为|换成)$/iu.test(key(text)))
      return { ...wait, interrupt: true };
    if (!target || halted(target)) return { ...wait, action: "stop", interrupt: true };
    if (mode === "act" && firstPreview && !cancelled && /^(?:不对|说错了?|改成|改为|换成)$/u.test(key(correction[0]))) {
      target = reverseScroll(firstPreview, text.slice(0, correction.index), target) ?? target;
    }
  }

  const phrase = withoutRequest(key(target))
    .replace(/(?:一下吧|吧|please)$/iu, "")
    .trim();
  const reversible = scroll.test(phrase);
  const early =
    !/[,，、…:：;；]$/u.test(text) &&
    (reversible || navigate.test(phrase) || inspect.test(phrase) || (mode === "guide" && guide.test(phrase)));
  // Keep the full final when the correction needs its context, e.g. "not
  // that one, the other one". Never guess an action from a trailing noun.
  const instruction = early ? target : text;
  const prior = previous ?? accepted;
  const same = !!prior && sameLiveSpeech(prior, instruction);
  if (same && accepted && (accepted === prior || sameLiveSpeech(accepted, instruction)))
    return { ...wait, action: "duplicate", text: instruction };
  if (phase === "preview" && prior) {
    if (same) return wait;
    // A fresh correction must interrupt even if its target is a prefix of
    // the old command. A repeated lead-in belongs to the same correction.
    if (unstablePreview(target, prior, early)) {
      if (!correction && !cancelled) return wait;
      if (text.endsWith(target) && previousTranscript) {
        if (previousTranscript.startsWith(text.slice(0, -target.length))) return wait;
        // The same correction may lose a few trailing syllables while
        // the recognizer revises spaces or punctuation around its marker.
        const previousMarker = Array.from(previousTranscript.matchAll(revise)).at(-1);
        if (
          correction &&
          previousMarker &&
          key(correction[0]) === key(previousMarker[0]) &&
          sameLiveSpeech(text.slice(0, correction.index), previousTranscript.slice(0, previousMarker.index))
        )
          return wait;
      }
    }
  }
  const interrupt = !same && (!!prior || !!correction || cancelled);
  // Explicit click commands in Act can become direct named actions on
  // a final. Never spend their one delivery on a provisional activation.
  if (phase === "preview" && (!early || (mode === "act" && phrase.startsWith("点击")))) return { ...wait, interrupt };
  return {
    action: "submit",
    interrupt,
    text: instruction,
    delayMs: phase === "final" || interrupt ? 0 : reversible ? 48 : 90,
  };
}
