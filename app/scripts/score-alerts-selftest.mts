/**
 * scoreAlerts.ts 的自测（纯函数，无网络）。
 * 跑法：cd app && npx tsx scripts/score-alerts-selftest.mts
 * 若没有 tsx：node --experimental-strip-types scripts/score-alerts-selftest.mts（Node 22+）
 */
import {
  buildScoreAlerts,
  eventSignature,
  hasScoreGain,
  scoreAlertText,
  scoreEntryWatermarkMs,
  SCORE_ALERT_EPOCH,
  type ScoreAlertSub,
} from '../src/lib/scoreAlerts.ts';

let pass = 0;
let fail = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}\n     got ${a}\n     want ${e}`); }
}

const quiz = (id: string, title: string, created_at = '2026-11-01T00:00:00Z') => ({ id, title, created_at });

const sub = (
  user_id: string,
  quiz_id: string,
  opts: {
    name?: string | null;
    bonus?: number;
    card?: number | undefined;
    corrAt?: string | null;
    status?: string;
    submittedAt?: string | null;
  } = {},
): ScoreAlertSub => ({
  quiz_id,
  user_id,
  name: opts.name ?? user_id,
  status: opts.status ?? 'submitted',
  grading: {
    bonus: opts.bonus ?? 0,
    ...(opts.card === undefined ? {} : { card_bonus: opts.card }),
  },
  correction: opts.corrAt === null ? null : { submitted_at: opts.corrAt ?? '2026-12-01T00:00:00Z' },
  submitted_at: opts.submittedAt ?? undefined,
});

const run = (input: Parameters<typeof buildScoreAlerts>[0]) => buildScoreAlerts({
  ...input,
  epoch: input.epoch ?? SCORE_ALERT_EPOCH,
});

console.log('— eventSignature / hasScoreGain');
check('只订正', eventSignature({ correction: { submitted_at: 'x' }, grading: { bonus: 2 } }), 'c');
check('只用卡（值 0 也算用过）', eventSignature({ correction: null, grading: { card_bonus: 0 } }), 'b');
check('两者都有', eventSignature({ correction: { submitted_at: 'x' }, grading: { bonus: 2, card_bonus: 2 } }), 'cb');
check('都没发生', eventSignature({ correction: null, grading: { bonus: 0 } }), null);
check('订正加分为 0 不算抬高分数', hasScoreGain({ grading: { bonus: 0 } }), false);
check('用卡但加成 0 不算抬高分数', hasScoreGain({ grading: { card_bonus: 0 } }), false);

console.log('— 首次上线（无 ack）：只看 epoch 之后的事件');
{
  const items = run({
    quizzes: [quiz('q1', 'AS Family Week 14')],
    subs: [sub('u1', 'q1', { name: '张三', bonus: 1, corrAt: '2026-12-02T02:36:00Z' })],
    acks: {},
    cardUses: [],
  });
  check('产生一条', items.length, 1);
  check('人数与文案', [items[0].count, scoreAlertText(items[0])], [1, '张三在「AS Family Week 14」上次登分后有分数变化，请重新登分']);
  check('事件快照', items[0].events, { u1: 'c' });
}
{
  const items = run({
    quizzes: [quiz('q1', 'Old')],
    subs: [sub('u1', 'q1', { bonus: 2, corrAt: '2026-09-20T00:00:00Z' })],
    acks: {},
    cardUses: [],
  });
  check('epoch 之前的旧订正不提醒', items.length, 0);
}

console.log('— 已确认：签名一致就不再提醒');
{
  const items = run({
    quizzes: [quiz('q1', 'AS Family Week 14')],
    subs: [sub('u1', 'q1', { bonus: 1, corrAt: '2026-12-02T02:36:00Z' })],
    acks: { q1: { quiz_id: 'q1', events: { u1: 'c' }, acked_at: '2026-12-02T03:00:00Z' } },
    cardUses: [],
  });
  check('确认后消失', items.length, 0);
}
{
  const items = run({
    quizzes: [quiz('q1', 'AS Family Week 14')],
    subs: [
      sub('u1', 'q1', { bonus: 1, corrAt: '2026-12-02T02:36:00Z' }),
      sub('u2', 'q1', { bonus: 1, card: 2, corrAt: '2026-12-02T02:40:00Z' }),
    ],
    acks: { q1: { quiz_id: 'q1', events: { u1: 'c' }, acked_at: '2026-12-02T03:00:00Z' } },
    cardUses: [],
  });
  check('确认后又有学生订正 → 仍提醒 1 人', [items.length, items[0]?.count], [1, 1]);
  check('两类都有时文案', scoreAlertText(items[0]), 'u2在「AS Family Week 14」上次登分后有分数变化，请重新登分');
}

console.log('— 重判不提醒（签名不变，只改分数）');
{
  const items = run({
    quizzes: [quiz('q1', 'AS Methodology Week 11')],
    subs: [sub('u1', 'q1', { bonus: 5, corrAt: '2026-11-14T11:52:00Z' })],
    // 教师已确认过该生的订正（当时的 bonus 可能是 2）
    acks: { q1: { quiz_id: 'q1', events: { u1: 'c' }, acked_at: '2026-11-15T00:00:00Z' } },
    cardUses: [],
  });
  check('重判抬高 bonus 不触发', items.length, 0);
}
{
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { bonus: 0, corrAt: '2026-12-01T00:00:00Z' })],
    acks: { q1: { quiz_id: 'q1', events: { u1: 'c' }, acked_at: '2026-12-01T12:00:00Z' } },
    cardUses: [],
  });
  check('订正全对但加分为 0 不提醒', items.length, 0);
  check('但签名会记进快照，供日后重判比对', items.length === 0, true);
}

console.log('— 加分卡');
{
  const items = run({
    quizzes: [quiz('q1', 'A2 Globalisation #3')],
    subs: [sub('u1', 'q1', { name: '李四', bonus: 0, card: 2, corrAt: null })],
    acks: {},
    cardUses: [{ user_id: 'u1', ref: 'q1', created_at: '2026-12-02T01:00:00Z' }],
  });
  check('用卡触发一条', [items.length, items[0]?.count], [1, 1]);
  check('只用卡文案', scoreAlertText(items[0]), '李四在「A2 Globalisation #3」上次登分后有分数变化，请重新登分');
}
{
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { bonus: 0, card: 0, corrAt: null })],
    acks: {},
    cardUses: [{ user_id: 'u1', ref: 'q1', created_at: '2026-12-02T01:00:00Z' }],
  });
  check('用卡但满分为 0 加成 → 不提醒', items.length, 0);
}

console.log('— 过滤与排序');
{
  const items = run({
    quizzes: [quiz('q1', '旧卷'), quiz('q2', '新卷')],
    subs: [
      sub('u1', 'q1', { bonus: 2, corrAt: '2026-11-10T00:00:00Z' }),
      sub('u2', 'q2', { bonus: 2, corrAt: '2026-12-02T00:00:00Z' }),
      sub('staff', 'q2', { bonus: 2, corrAt: '2026-12-02T00:00:00Z' }),
      sub('u3', 'q2', { bonus: 2, corrAt: '2026-12-02T00:00:00Z', status: 'in_progress' }),
    ],
    acks: {},
    cardUses: [],
    staffIds: new Set(['staff']),
  });
  check('教职工与未交卷被排除', items.map((i) => [i.quizId, i.count]), [['q2', 1], ['q1', 1]]);
  check('最新事件排第一', items[0].quizId, 'q2');
}
{
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { name: '王五', bonus: 1, corrAt: '2026-12-02T00:00:00Z' })],
    acks: { q1: { quiz_id: 'q1', events: {}, acked_at: '2026-12-01T00:00:00Z' } },
    cardUses: [],
  });
  check('人数统计不受 ack 里其他人的签名影响', items[0].count, 1);
}

console.log('— 登分后交卷（2026-12-08 新增）');
{
  // 教师 12-05 登过分，学生 12-06 才交 ⇒ 提醒
  const items = run({
    quizzes: [quiz('q1', 'AS Family Week 14')],
    subs: [sub('u1', 'q1', { name: '张三', corrAt: null, submittedAt: '2026-12-06T00:00:00Z' })],
    acks: {},
    cardUses: [],
    entries: { q1: { entered_at: '2026-12-05T00:00:00Z' } },
  });
  check('登分后交卷 → 提醒 1 人', [items.length, items[0]?.count], [1, 1]);
  check('归类为 late', items[0].lateCount, 1);
  check('文案点明是谁与哪份卷', scoreAlertText(items[0]), '张三在「AS Family Week 14」上次登分后有分数变化，请重新登分');
}
{
  // ⚠ 教师 2026-12-08 澄清的核心口径：迟交但**早于**登分 ⇒ 已经在登分时一起录进学校系统了，不提醒。
  const items = run({
    quizzes: [quiz('q1', 'AS Family Week 14')],
    subs: [sub('u1', 'q1', { name: '张三', corrAt: null, submittedAt: '2026-12-06T00:00:00Z' })],
    acks: {},
    cardUses: [],
    entries: { q1: { entered_at: '2026-12-07T00:00:00Z' } },
  });
  check('迟交早于登分 → 不提醒', items.length, 0);
}
{
  // 同一份卷：一个人迟交早于登分（不提醒），另一个人迟交晚于登分（提醒）
  const items = run({
    quizzes: [quiz('q1', 'AS Family Week 14')],
    subs: [
      sub('u1', 'q1', { name: '已录进去的', corrAt: null, submittedAt: '2026-12-06T00:00:00Z' }),
      sub('u2', 'q1', { name: '登分后才来', corrAt: null, submittedAt: '2026-12-08T00:00:00Z' }),
    ],
    acks: {},
    cardUses: [],
    entries: { q1: { entered_at: '2026-12-07T00:00:00Z' } },
  });
  check('只提醒登分之后交的那个人', [items[0].count, items[0].names], [1, ['登分后才来']]);
}
{
  // 学生 12-04 就交了，教师 12-05 才登分 ⇒ 不提醒
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { corrAt: null, submittedAt: '2026-12-04T00:00:00Z' })],
    acks: {},
    cardUses: [],
    entries: { q1: { entered_at: '2026-12-05T00:00:00Z' } },
  });
  check('登分前交的不提醒', items.length, 0);
}
{
  // 从未登分过（无 entries 无 ack）⇒ 没有基线，不提醒迟交
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { corrAt: null, submittedAt: '2026-12-06T00:00:00Z' })],
    acks: {},
    cardUses: [],
  });
  check('没有登分基线时不提醒', items.length, 0);
}
{
  // 「我已更新」的 acked_at 也抬水位线
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { corrAt: null, submittedAt: '2026-12-02T00:00:00Z' })],
    acks: { q1: { quiz_id: 'q1', events: {}, acked_at: '2026-12-03T00:00:00Z' } },
    cardUses: [],
  });
  check('确认时间晚于交卷 → 不提醒', items.length, 0);
}
{
  // 水位线取两个来源的较晚者
  check(
    '水位线取较晚的确认时间',
    scoreEntryWatermarkMs({
      ack: { quiz_id: 'q1', acked_at: '2026-12-05T00:00:00Z' },
      entry: { entered_at: '2026-12-03T00:00:00Z' },
    }),
    Date.parse('2026-12-05T00:00:00Z'),
  );
  check('两者都没有 → null', scoreEntryWatermarkMs({ ack: null, entry: null }), null);
}
{
  // 横幅只看「晚于登分」，不看截止时间（教师 2026-12-08：这个不区分截止时间
  // 仅对横幅有效；即使没过截止，晚于登分也算漏了分）。
  const items = run({
    quizzes: [quiz('q1', 'A2 Education Week 9')],
    subs: [sub('u1', 'q1', { corrAt: null, submittedAt: '2026-12-06T00:00:00Z' })],
    acks: {},
    cardUses: [],
    entries: { q1: { entered_at: '2026-12-05T00:00:00Z' } },
  });
  check('不比对截止时间，晚于登分即提醒', [items[0].lateCount, items[0].count], [1, 1]);
  check('文案同样点名到人', scoreAlertText(items[0]), 'u1在「A2 Education Week 9」上次登分后有分数变化，请重新登分');
}
{
  // 同一人既订正又登分后交卷 ⇒ 按人去重只算 1
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { bonus: 3, corrAt: '2026-12-06T00:00:00Z', submittedAt: '2026-12-06T00:00:00Z' })],
    acks: {},
    cardUses: [],
    entries: { q1: { entered_at: '2026-12-05T00:00:00Z' } },
  });
  check('按人去重', items[0].count, 1);
  check('两类原因都记上', [items[0].correctionCount, items[0].lateCount], [1, 1]);
  check('混合原因文案也只说结论', scoreAlertText(items[0]), 'u1在「Q」上次登分后有分数变化，请重新登分');
}

console.log('— 横幅文案：点名到人 + 点名到卷（2026-12-08 教师指定句式）');
{
  const items = run({
    quizzes: [quiz('q1', 'AS Homework #19 (Family #3)')],
    subs: [
      sub('u1', 'q1', { name: '张三', bonus: 2, corrAt: '2026-12-06T00:00:00Z' }),
      sub('u2', 'q1', { name: '李四', bonus: 2, corrAt: '2026-12-06T00:00:00Z' }),
      sub('u3', 'q1', { name: '王五', bonus: 2, corrAt: '2026-12-06T00:00:00Z' }),
    ],
    acks: {},
    cardUses: [],
  });
  check('两人以内全列名', scoreAlertText(run({
    quizzes: [quiz('q1', 'Q')],
    subs: [
      sub('u1', 'q1', { name: '张三', bonus: 2, corrAt: '2026-12-06T00:00:00Z' }),
      sub('u2', 'q1', { name: '李四', bonus: 2, corrAt: '2026-12-06T00:00:00Z' }),
    ],
    acks: {},
    cardUses: [],
  })[0]), '张三、李四在「Q」上次登分后有分数变化，请重新登分');
  check('超过两人只列前两个', scoreAlertText(items[0]), '张三、李四 等 3 人在「AS Homework #19 (Family #3)」上次登分后有分数变化，请重新登分');
  check('volume 里仍是全名单', items[0].names.length, 3);
}
{
  // 没有名字（账号没填真名）时退化成人数，不出现空的名单位置
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [sub('u1', 'q1', { name: '', bonus: 2, corrAt: '2026-12-06T00:00:00Z', submittedAt: null })],
    acks: {},
    cardUses: [],
  });
  check('无名字时用人数', scoreAlertText(items[0]), '1 名学生在「Q」上次登分后有分数变化，请重新登分');
}
{
  // 无人名可显且多人 ⇒ 「N 名学生」，不能写成「等 N 人」
  const items = run({
    quizzes: [quiz('q1', 'Q')],
    subs: [
      sub('u1', 'q1', { name: '', bonus: 2, corrAt: '2026-12-06T00:00:00Z', submittedAt: null }),
      sub('u2', 'q1', { name: '  ', bonus: 2, corrAt: '2026-12-06T00:00:00Z', submittedAt: null }),
    ],
    acks: {},
    cardUses: [],
  });
  check('多人无名时用「N 名学生」', scoreAlertText(items[0]), '2 名学生在「Q」上次登分后有分数变化，请重新登分');
}

console.log(`\n${pass} passed / ${fail} failed`);
if (fail > 0) process.exit(1);
