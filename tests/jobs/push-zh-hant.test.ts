import { describe, expect, it } from 'vitest';
import { buildPushPayload, type RegisteredPushEventType } from '../../src/jobs/push-payloads';

const id = '10000000-0000-4000-8000-000000000001';
const cases: [RegisteredPushEventType, object, string, string][] = [
  [
    'chat_message',
    { sender_name: '张教练', preview: '视频看过了', conversation_id: id, seq: 1 },
    '新訊息',
    '你收到一條新訊息',
  ],
  [
    'missed_training',
    { student_name: '张同学', consecutive_days: 2, student_id: id },
    '學員缺練提醒',
    '有學員已 2 天未訓練',
  ],
  [
    'pr_congrats',
    { student_name: '张同学', lift_name: '硬拉', increase_kg: 2.5, student_id: id },
    '破 PR 🎉',
    '有學員實測重量新高 ↑2.5kg',
  ],
  [
    'video_pending',
    {
      student_name: '张同学',
      exercise_name: '杠铃卧推',
      exercise_is_custom: false,
      student_id: id,
      video_id: id,
    },
    '新影片待反饋',
    '有學員上傳了訓練影片',
  ],
  ['bind_request', { student_name: '张同学', request_id: id }, '新學員申請', '有學員申請繫結'],
  [
    'bind_accepted',
    { coach_name: 'Alex', student_id: id, request_id: id },
    '教練已接受你的申請',
    '開啟 MeetPR 看看接下來做什麼',
  ],
  [
    'bind_ended',
    { coach_name: 'Alex', student_id: id, request_id: id },
    '教練已與你解綁',
    '訓練記錄都還在，輸入邀請碼可重新綁定',
  ],
  [
    'plan_shift',
    { student_name: '张同学', shift_days: 2, student_id: id, plan_id: id },
    '學員順延了課表',
    '有學員將本週期順延 2 天',
  ],
  [
    'plan_updated',
    { coach_name: '张教练', student_id: id, plan_id: id },
    '教練更新了你的課表',
    '教練調整了你正在練的課表，開啟看看',
  ],
  [
    'plan_shifted',
    {
      coach_name: '张教练',
      student_id: id,
      plan_id: id,
      anchor_date: '2026-10-22',
      offset_days: 2,
    },
    '教練調整了你的課表日期',
    '教練把 10月22日 起的訓練後移了 2 天',
  ],
  [
    'plan_shift_undone',
    { coach_name: '张教练', student_id: id, plan_id: id },
    '教練復原了上次的日期調整',
    '教練恢復了原來的推薦日期',
  ],
  [
    'plan_published',
    { trainee_id: id, plan_id: id },
    '教練發布了新課表',
    '新的訓練週期已經準備好，開啟看看',
  ],
  [
    'coach_daily_digest',
    {
      aps: { alert: { title: '昨日训练摘要', body: '昨天：1 练完 · 2 缺练' } },
      counts: { session_completed: 1, missed_training: 2 },
      gym_day: '2026-10-22',
    },
    '昨日訓練摘要',
    '昨天：1 練完 · 2 缺練',
  ],
];

describe('all push locales', () => {
  it.each(['[图片]', '[训练组]'])('accepts marked and unmarked legacy preview %s', (preview) => {
    const payload = { sender_name: '教练', preview, conversation_id: id, seq: 1 };
    const alert = { title: '新訊息', body: '你收到一條新訊息' };
    expect(buildPushPayload('chat_message', payload, 'zh-Hant').alert).toEqual(alert);
    expect(
      buildPushPayload(
        'chat_message',
        {
          ...payload,
          preview_is_system: true,
          display_name_is_fallback: true,
        },
        'zh-Hant',
      ).alert,
    ).toEqual(alert);
  });
  it('omits a coach-created name even when it equals a catalog name', () => {
    const result = buildPushPayload(
      'video_pending',
      {
        student_name: '张同学',
        exercise_name: '杠铃卧推',
        exercise_is_custom: true,
        student_id: id,
        video_id: id,
      },
      'zh-Hant',
    );
    expect(result.alert.body).toBe('有學員上傳了訓練影片');
  });
  it.each(cases)('%s preserves existing Chinese and English payloads', (event, payload) => {
    expect([
      buildPushPayload(event, payload, 'zh'),
      buildPushPayload(event, payload, 'en'),
    ]).toMatchSnapshot();
  });
  it.each(cases)('%s renders the traditional Chinese alert', (event, payload, title, body) => {
    const alert = buildPushPayload(event, payload, 'zh-Hant').alert;
    expect(alert).toEqual({ title, body });
    expect(alert).toMatchSnapshot();
  });
});
