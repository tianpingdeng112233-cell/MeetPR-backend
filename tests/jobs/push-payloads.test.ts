import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  buildPushPayload,
  REGISTERED_PUSH_EVENT_TYPES,
  type RegisteredPushEventType,
} from '../../src/jobs/push-payloads';

describe('push payload builders', () => {
  it('builds the bind_accepted contract for the student', () => {
    const studentId = randomUUID();
    const requestId = randomUUID();
    expect(
      buildPushPayload('bind_accepted', {
        coach_name: '张教练',
        student_id: studentId,
        request_id: requestId,
      }),
    ).toEqual({
      alert: {
        title: '教练已接受你的申请',
        body: '打开 MeetPR 看看接下来做什么',
      },
      collapseId: `bind-accepted-${requestId}`,
      threadId: 'bind_accepted',
      custom: { kind: 'bind_accepted', student_id: studentId, request_id: requestId },
    });
    expect(REGISTERED_PUSH_EVENT_TYPES).toContain('bind_accepted');
  });

  it.each([
    ['en', 'Alex', 'Your coach accepted your request', "Open MeetPR to see what's next"],
    ['zh-Hant', '张教练', '教練已接受你的申請', '開啟 MeetPR 看看接下來做什麼'],
  ] as const)('localizes bind_accepted in %s with a named coach', (locale, name, title, body) => {
    expect(
      buildPushPayload(
        'bind_accepted',
        {
          coach_name: name,
          student_id: randomUUID(),
          request_id: randomUUID(),
        },
        locale,
      ).alert,
    ).toEqual({ title, body });
  });

  it.each([undefined, null, '', '   '])(
    'uses localized bind_accepted fallback for coach name %s',
    (coachName) => {
      const payload = { coach_name: coachName, student_id: randomUUID(), request_id: randomUUID() };
      expect(buildPushPayload('bind_accepted', payload).alert).toEqual({
        title: '教练已接受你的申请',
        body: '打开 MeetPR 看看接下来做什么',
      });
      expect(buildPushPayload('bind_accepted', payload, 'zh-Hant').alert).toEqual({
        title: '教練已接受你的申請',
        body: '開啟 MeetPR 看看接下來做什麼',
      });
      expect(buildPushPayload('bind_accepted', payload, 'en').alert).toEqual({
        title: 'Your coach accepted your request',
        body: "Open MeetPR to see what's next",
      });
    },
  );

  it('uses neutral English bind_accepted copy for a Chinese coach name', () => {
    expect(
      buildPushPayload(
        'bind_accepted',
        {
          coach_name: '张教练',
          student_id: randomUUID(),
          request_id: randomUUID(),
        },
        'en',
      ).alert.title,
    ).toBe('Your coach accepted your request');
  });

  it('builds the coach plan_shifted contract in Chinese and English', () => {
    const studentId = randomUUID();
    const planId = randomUUID();
    const payload = {
      coach_name: 'Coach A',
      student_id: studentId,
      plan_id: planId,
      anchor_date: '2026-09-02',
      offset_days: 3,
    };

    expect(buildPushPayload('plan_shifted', payload)).toEqual({
      alert: {
        title: '教练调整了你的计划日期',
        body: '教练把 9月2日 起的训练后移了 3 天',
      },
      collapseId: planId,
      threadId: 'plan_updated',
      custom: { kind: 'plan_shifted', student_id: studentId, plan_id: planId },
    });
    expect(buildPushPayload('plan_shifted', payload, 'en')).toEqual({
      alert: {
        title: 'Your plan dates changed',
        body: 'Your coach moved your training from Sep 2 onward by 3 days',
      },
      collapseId: planId,
      threadId: 'plan_updated',
      custom: { kind: 'plan_shifted', student_id: studentId, plan_id: planId },
    });
    expect(REGISTERED_PUSH_EVENT_TYPES).toContain('plan_shifted');
  });

  it('builds the coach plan_shift_undone contract in Chinese and English', () => {
    const studentId = randomUUID();
    const planId = randomUUID();
    const payload = { coach_name: 'Coach A', student_id: studentId, plan_id: planId };

    expect(buildPushPayload('plan_shift_undone', payload)).toEqual({
      alert: {
        title: '教练撤销了上次的日期调整',
        body: '教练恢复了原来的推荐日期',
      },
      collapseId: planId,
      threadId: 'plan_updated',
      custom: { kind: 'plan_shift_undone', student_id: studentId, plan_id: planId },
    });
    expect(buildPushPayload('plan_shift_undone', payload, 'en')).toEqual({
      alert: {
        title: 'Plan date change undone',
        body: 'Your coach restored the previous dates',
      },
      collapseId: planId,
      threadId: 'plan_updated',
      custom: { kind: 'plan_shift_undone', student_id: studentId, plan_id: planId },
    });
    expect(REGISTERED_PUSH_EVENT_TYPES).toContain('plan_shift_undone');
  });

  it.each([
    {
      locale: 'zh',
      original: { title: '教练更新了你的计划', body: '教练调整了你正在练的计划，打开看看' },
      extended: { title: '教练写好了后面的训练', body: '新的训练日已经排好，打开看看' },
    },
    {
      locale: 'zh-Hant',
      original: { title: '教練更新了你的課表', body: '教練調整了你正在練的課表，開啟看看' },
      extended: { title: '教練寫好了後面的訓練', body: '新的訓練日已經排好，開啟看看' },
    },
    {
      locale: 'en',
      original: { title: 'Your plan was updated', body: 'Your coach adjusted your current plan' },
      extended: {
        title: 'Your coach added more training',
        body: 'New sessions are ready. Take a look',
      },
    },
  ] as const)(
    'changes only the plan_updated alert for more training in $locale',
    ({ locale, original, extended }) => {
      const studentId = randomUUID();
      const planId = randomUUID();
      const payload = { coach_name: 'Coach A', student_id: studentId, plan_id: planId };
      const routing = {
        collapseId: `plan-updated-${planId}`,
        threadId: 'plan_updated',
        custom: { kind: 'plan_updated', student_id: studentId, plan_id: planId },
      };

      expect(REGISTERED_PUSH_EVENT_TYPES).toContain('plan_updated');
      expect(buildPushPayload('plan_updated', JSON.stringify(payload), locale)).toEqual({
        ...routing,
        alert: original,
      });
      expect(
        buildPushPayload('plan_updated', { ...payload, training_extended: true }, locale),
      ).toEqual({
        ...routing,
        alert: extended,
      });
      expect(
        buildPushPayload('plan_updated', { ...payload, training_extended: false }, locale),
      ).toEqual({
        ...routing,
        alert: original,
      });
    },
  );

  it('builds the plan_published contract from the existing outbox payload', () => {
    const traineeId = randomUUID();
    const planId = randomUUID();
    const payload = { plan_id: planId, trainee_id: traineeId };

    expect(buildPushPayload('plan_published', payload)).toEqual({
      alert: {
        title: '教练发布了新计划',
        body: '新的训练周期已经准备好，打开看看',
      },
      collapseId: `plan-published-${planId}`,
      threadId: 'plan_published',
      custom: { kind: 'plan_published', student_id: traineeId, plan_id: planId },
    });
    expect(buildPushPayload('plan_published', payload, 'en')).toEqual({
      alert: {
        title: 'New plan published',
        body: 'Your next training cycle is ready',
      },
      collapseId: `plan-published-${planId}`,
      threadId: 'plan_published',
      custom: { kind: 'plan_published', student_id: traineeId, plan_id: planId },
    });
    expect(REGISTERED_PUSH_EVENT_TYPES).toContain('plan_published');
  });

  it('builds the locked six-event APNs contracts', () => {
    const studentId = randomUUID();
    const conversationId = randomUUID();
    const videoId = randomUUID();
    const requestId = randomUUID();
    const planId = randomUUID();

    expect(
      buildPushPayload('chat_message', {
        sender_name: '王晨曦',
        preview: '今天练吗？',
        conversation_id: conversationId,
        seq: 7,
      }),
    ).toEqual({
      alert: { title: '新消息', body: '你收到一条新消息' },
      collapseId: `conv-${conversationId}`,
      threadId: 'chat_message',
      custom: { kind: 'chat_message', conversation_id: conversationId, seq: 7 },
    });
    expect(
      buildPushPayload('missed_training', {
        student_name: '钱骁',
        consecutive_days: 3,
        student_id: studentId,
      }),
    ).toMatchObject({
      alert: { title: '学员缺练提醒', body: '有学员已 3 天未训练' },
      custom: { kind: 'missed_training', student_id: studentId },
    });
    expect(
      buildPushPayload('pr_congrats', {
        student_name: '小李',
        lift_name: '深蹲',
        increase_kg: 2.5,
        student_id: studentId,
      }),
    ).toMatchObject({
      alert: { title: '破 PR 🎉', body: '有学员实测重量新高 ↑2.5kg' },
      custom: { kind: 'pr_congrats', student_id: studentId },
    });
    expect(
      buildPushPayload('video_pending', {
        student_name: '王晨曦',
        exercise_name: '比赛式深蹲',
        student_id: studentId,
        video_id: videoId,
      }),
    ).toMatchObject({
      alert: { title: '新视频待反馈', body: '有学员上传了训练视频' },
      collapseId: `vid-${studentId}`,
      custom: { kind: 'video_pending', student_id: studentId, video_id: videoId },
    });
    expect(
      buildPushPayload('bind_request', { student_name: '陈某', request_id: requestId }),
    ).toMatchObject({
      alert: { title: '新学员申请', body: '有学员申请绑定' },
      custom: { kind: 'bind_request', request_id: requestId },
    });
    expect(
      buildPushPayload('plan_shift', {
        student_name: '小张',
        shift_days: 2,
        student_id: studentId,
        plan_id: planId,
      }),
    ).toMatchObject({
      alert: { title: '学员顺延了计划', body: '有学员将本周期顺延 2 天' },
      collapseId: `shift-${planId}`,
      custom: { kind: 'plan_shift', student_id: studentId, plan_id: planId },
    });
  });

  it('renders English copy for global recipients', () => {
    const studentId = randomUUID();
    const videoId = randomUUID();
    const requestId = randomUUID();
    const planId = randomUUID();

    expect(
      buildPushPayload(
        'chat_message',
        {
          sender_name: 'Alex',
          preview: 'message text',
          conversation_id: randomUUID(),
          seq: 1,
        },
        'en',
      ).alert,
    ).toEqual({ title: 'New message', body: 'You have a new message' });
    expect(
      buildPushPayload(
        'missed_training',
        { student_name: 'Alex', consecutive_days: 1, student_id: studentId },
        'en',
      ).alert,
    ).toEqual({ title: 'Missed training', body: "A student hasn't trained for 1 day" });

    // Both catalog and free-text lift names use the same alert.
    expect(
      buildPushPayload(
        'pr_congrats',
        { student_name: 'Alex', lift_name: '深蹲', increase_kg: 2.5, student_id: studentId },
        'en',
      ).alert,
    ).toEqual({ title: 'New PR 🎉', body: 'A student hit a new weight PR ↑2.5kg' });
    expect(
      buildPushPayload(
        'pr_congrats',
        { student_name: 'Alex', lift_name: 'Squat', increase_kg: 2.5, student_id: studentId },
        'en',
      ).alert,
    ).toEqual({ title: 'New PR 🎉', body: 'A student hit a new weight PR ↑2.5kg' });

    expect(
      buildPushPayload(
        'video_pending',
        {
          student_name: 'Alex',
          exercise_name: '比赛式深蹲',
          student_id: studentId,
          video_id: videoId,
        },
        'en',
      ).alert,
    ).toEqual({ title: 'New video to review', body: 'A student uploaded a training video' });

    expect(
      buildPushPayload('bind_request', { student_name: 'Alex', request_id: requestId }, 'en').alert,
    ).toEqual({ title: 'New student request', body: 'A student requested to link' });

    expect(
      buildPushPayload(
        'plan_shift',
        { student_name: 'Alex', shift_days: 2, student_id: studentId, plan_id: planId },
        'en',
      ).alert,
    ).toEqual({ title: 'Plan shifted', body: 'A student shifted this cycle by 2 days' });
  });
});

describe.each(['zh', 'zh-Hant', 'en'] as const)('APNs alert privacy in %s', (locale) => {
  // IDs and dates must satisfy the existing outbox schemas. IDs also act as
  // sentinels. The formatted anchor date is permitted in plan_shifted.
  const id = 'deadbeef-0000-4000-8000-000000000001';
  const student = { student_name: 'SENTINEL_student', student_id: id };
  const plan = { coach_name: 'SENTINEL_coach', student_id: id, plan_id: id };
  const binding = { coach_name: 'SENTINEL_coach', student_id: id, request_id: id };
  const fixtures = {
    chat_message: {
      sender_name: 'SENTINEL_sender',
      preview: 'SENTINEL_原文',
      conversation_id: id,
      seq: 1,
      preview_is_system: true,
      display_name_is_fallback: true,
    },
    missed_training: { ...student, consecutive_days: 2 },
    pr_congrats: { ...student, lift_name: 'SENTINEL_lift', increase_kg: 2.5 },
    video_pending: {
      ...student,
      exercise_name: 'SENTINEL_exercise',
      exercise_is_custom: true,
      video_id: id,
    },
    bind_request: { student_name: 'SENTINEL_student', request_id: id },
    bind_accepted: binding,
    bind_ended: binding,
    plan_shift: { ...student, plan_id: id, shift_days: 2 },
    plan_updated: plan,
    plan_shifted: { ...plan, anchor_date: '2099-12-30', offset_days: 1 },
    plan_shift_undone: plan,
    plan_published: { trainee_id: id, plan_id: id },
    coach_daily_digest: {
      aps: { alert: { title: 'SENTINEL_title', body: 'SENTINEL_body' } },
      gym_day: '2099-12-31',
      counts: { session_completed: 1, SENTINEL_count: 2 },
    },
  } satisfies Record<RegisteredPushEventType, object>;

  it.each(REGISTERED_PUSH_EVENT_TYPES)('%s excludes payload text from title and body', (kind) => {
    const { title, body } = buildPushPayload(kind, JSON.stringify(fixtures[kind]), locale).alert;
    expect(title + body).not.toMatch(/SENTINEL|deadbeef|2099-12-31/);
  });
});

describe('legacy digest alerts', () => {
  const aps = { alert: { title: 'SENTINEL_title', body: 'SENTINEL_body' } };
  const gym_day = '2026-12-12';
  it.each([
    ['zh', '昨日训练摘要', '昨天：1 练完'],
    ['en', "Yesterday's training recap", 'Yesterday: 1 done'],
  ] as const)('renders the %s recap from numeric counts', (locale, title, body) => {
    expect(
      buildPushPayload(
        'coach_daily_digest',
        {
          aps,
          counts: { session_completed: 1 },
          gym_day,
        },
        locale,
      ).alert,
    ).toEqual({ title, body });
  });

  it.each(['zh', 'zh-Hant', 'en'] as const)(
    'delivers a fixed %s alert with no known counts',
    (locale) => {
      const result = buildPushPayload(
        'coach_daily_digest',
        {
          aps,
          counts: { SENTINEL_count: 2 },
          gym_day,
          locale,
        },
        locale,
      );
      const title = {
        zh: '昨日训练摘要',
        'zh-Hant': '昨日訓練摘要',
        en: "Yesterday's training recap",
      }[locale];
      expect(result.alert).toEqual({ title, body: title });
    },
  );
});
