import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  mailSender,
  sendContactRequestNotification,
  sendAppFeedbackNotification,
  sendPasswordResetEmail,
  sendSignupCodeEmail,
  sendAlreadyRegisteredEmail,
  sendCoachWelcomeEmail,
} from '../../src/services/mail';

describe('Resend mail service', () => {
  it('posts the reset code as text and HTML with bearer authentication', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 202 })),
    );

    await sendPasswordResetEmail(
      {
        apiKey: 'resend-secret',
        from: 'MeetPR <no-reply@example.com>',
        to: 'student@example.com',
        code: '001234',
      },
      fetchMock,
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init).toMatchObject({
      method: 'POST',
      headers: {
        Authorization: 'Bearer resend-secret',
        'Content-Type': 'application/json',
      },
    });
    if (typeof init?.body !== 'string') throw new Error('expected a JSON request body');
    const payload = JSON.parse(init.body) as Record<string, unknown>;
    expect(payload).toMatchObject({
      from: 'MeetPR <no-reply@example.com>',
      to: ['student@example.com'],
      subject: 'Your MeetPR password reset code',
    });
    expect(payload.text).toContain('001234');
    expect(payload.html).toContain('001234');
    expect(payload.text).toContain('10 minutes');
  });

  it('rejects a non-success Resend response', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 503 })),
    );

    await expect(
      sendPasswordResetEmail(
        {
          apiKey: 'resend-secret',
          from: 'MeetPR <no-reply@example.com>',
          to: 'student@example.com',
          code: '123456',
        },
        fetchMock,
      ),
    ).rejects.toThrow('Resend returned 503');
  });
});

describe('localized email content', () => {
  const input = {
    apiKey: 'test-key',
    from: 'test@example.com',
    to: 'student@example.com',
    code: '001234',
  };
  it('preserves every byte of the default English reset message', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 202 })),
    );
    await sendPasswordResetEmail(input, fetchMock);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toMatchObject({
      subject: 'Your MeetPR password reset code',
      text: 'Your MeetPR password reset code is 001234. It expires in 10 minutes. If you did not request this, you can ignore this email.',
      html: '<p>Your MeetPR password reset code is <strong>001234</strong>.</p><p>It expires in 10 minutes. If you did not request this, you can ignore this email.</p>',
    });
  });

  it.each([
    [sendSignupCodeEmail, 'MeetPR 注册验证码', '001234'],
    [sendAlreadyRegisteredEmail, '你已经有 MeetPR 账号了', '登录'],
    [sendPasswordResetEmail, 'MeetPR 重置密码验证码', '001234'],
  ] as const)('sends Chinese text and HTML for %s', async (send, subject, detail) => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 202 })),
    );
    await send({ ...input, locale: 'zh' }, fetchMock);
    const payload = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as Record<
      string,
      string
    >;
    expect(payload.subject).toBe(subject);
    for (const body of [payload.text, payload.html]) {
      expect(body).toContain(detail);
      expect(body).toContain('忽略');
      expect(body).toContain(send === sendAlreadyRegisteredEmail ? '找回' : '10 分钟');
    }
  });

  it.each([
    [sendSignupCodeEmail, 'Your MeetPR signup code', '001234'],
    [sendAlreadyRegisteredEmail, 'You already have a MeetPR account', 'sign in'],
  ] as const)('defaults new email messages to English for %s', async (send, subject, detail) => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 202 })),
    );
    await send(input, fetchMock);
    const payload = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as Record<
      string,
      string
    >;
    expect(payload.subject).toBe(subject);
    for (const body of [payload.text, payload.html]) {
      expect(body).toContain(detail);
      expect(body).toContain('ignore');
      expect(body).toContain(send === sendAlreadyRegisteredEmail ? 'password' : '10 minutes');
    }
  });
});

describe('coach welcome guide', () => {
  it('gives ordered setup steps and a token-free coach login link in both formats', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 202 })),
    );
    await sendCoachWelcomeEmail(
      {
        apiKey: 'test-key',
        from: 'test@example.com',
        to: 'coach@example.com',
        url: 'https://meetpr.example/coach/set-password?token=synthetic&email=coach%40example.com',
      },
      fetchMock,
    );
    const payload = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string) as {
      text: string;
      html: string;
    };
    for (const body of [payload.text, payload.html]) {
      expect(body.indexOf('1. 设置密码')).toBeLessThan(body.indexOf('2. 安装 App 并登录'));
      expect(body.indexOf('2. 安装 App 并登录')).toBeLessThan(body.indexOf('3. 登录教练网页'));
      expect(body.indexOf('3. 登录教练网页')).toBeLessThan(body.indexOf('4. 邀请学员'));
      expect(body).toContain('coach@example.com');
      expect(body).toContain('App Store');
      expect(body).toContain('TestFlight');
      expect(body).toContain('7 天');
      expect(body).toContain('https://meetpr.example/coach/login');
      expect(body).toContain('复制邀请消息');
      expect(body).toContain('「接收」');
    }
    expect(payload.html).toContain('href="https://meetpr.example/coach/login"');
    expect(payload.html).toContain('token=synthetic&amp;email=');
    expect(payload.html).not.toContain('/coach/login?');
  });
});

it.each(['site_contact', 'vip_capacity'] as const)(
  'sends a plain-text %s notification through the injected transport',
  async (kind) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    await sendContactRequestNotification(
      {
        apiKey: randomUUID(),
        from: 'sender@example.test',
        to: 'inbox@example.test',
        kind,
        name: 'Coach',
        reach: 'wx-test',
        message: '<b>test</b>',
        created_at: new Date('2026-01-01T12:00:00Z'),
      },
      transport,
    );
    expect(transport).toHaveBeenCalledOnce();
    const body = transport.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Expected a JSON mail payload');
    const payload = JSON.parse(body) as { to: string[]; text: string; html?: string };
    expect(payload.to).toEqual(['inbox@example.test']);
    for (const field of ['Coach', 'wx-test', '<b>test</b>', '2026-01-01T12:00:00.000Z'])
      expect(payload.text).toContain(field);
    expect(payload.html).toBeUndefined();
  },
);

it.each(['learner@example.test', null])(
  'addresses app feedback with account email %s',
  async (email) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    await sendAppFeedbackNotification(
      {
        apiKey: 'test-key',
        from: 'sender@example.test',
        to: 'support@example.test',
        email,
        userId: 'student-id',
        nickname: '昵称',
        coachNames: ['教练甲'],
        category: 'suggestion',
        message: '正文',
        appVersion: '1.0',
        build: '46',
        platform: 'android',
        createdAt: new Date('2026-12-05T23:05:00Z'),
        screenshots: [new File([new Uint8Array([0, 255, 1])], '原图.png', { type: 'image/png' })],
      },
      transport,
    );
    expect(transport).toHaveBeenCalledOnce();
    const payload = JSON.parse(transport.mock.calls[0]?.[1]?.body as string) as {
      to: string[];
      reply_to?: string;
      subject: string;
      text: string;
      attachments: { filename: string; content: string }[];
    };
    expect(payload.to).toEqual(['support@example.test']);
    expect(payload.reply_to).toBe(email ?? undefined);
    expect(payload.subject).toBe('[App 反馈][建议] ' + (email ?? 'student-id'));
    for (const text of [
      '建议',
      '正文',
      '昵称',
      'student-id',
      '已绑定',
      '教练甲',
      '1.0',
      '46',
      'android',
      '2026-12-06 07:05',
    ])
      expect(payload.text).toContain(text);
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments[0]).toMatchObject({
      filename: expect.stringMatching(/\.png$/),
      content: 'AP8B',
    });
  },
);

describe('Aliyun mail', () => {
  const sender = mailSender({
    MAIL_PROVIDER: 'aliyun',
    ALIYUN_MAIL_SMTP_PASSWORD: 'smtp-test',
    RESEND_API_KEY: 'unused-test-key',
    EMAIL_FROM: 'no-reply@mail.meetpr.cn',
  });
  if (!sender) throw new Error('Expected configured sender');
  const to = 'support@meetpr.cn';
  const transport = () => ({
    fetch: vi.fn<typeof fetch>(),
    smtp: vi.fn().mockResolvedValue(undefined),
  });

  it('sends both signup code bodies through Hangzhou SMTP', async () => {
    const io = transport();
    await sendSignupCodeEmail({ ...sender, to, code: '001234' }, io);
    expect(io.fetch).not.toHaveBeenCalled();
    expect(io.smtp).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'smtpdm.aliyun.com',
        port: 465,
        secure: true,
        auth: { user: sender.from, pass: 'smtp-test' },
      }),
      expect.objectContaining({
        from: sender.from,
        to,
        subject: 'Your MeetPR signup code',
        text: expect.stringContaining('001234'),
        html: expect.stringContaining('001234'),
      }),
    );
  });

  it('reports SMTP failure without exposing the server response or retrying Resend', async () => {
    const io = transport();
    io.smtp.mockRejectedValue(new Error('rejected message with private details'));
    await expect(sendSignupCodeEmail({ ...sender, to, code: '001234' }, io)).rejects.toThrow(
      /^DirectMail SMTP delivery failed$/,
    );
    expect(io.fetch).not.toHaveBeenCalled();
  });

  it('preserves feedback screenshot bytes, types and reply address', async () => {
    const io = transport();
    const email = 'learner@example.test';
    await sendAppFeedbackNotification(
      {
        ...sender,
        to,
        email,
        userId: 'student-id',
        nickname: '昵称',
        coachNames: [],
        category: 'suggestion',
        message: '正文',
        appVersion: '1.0',
        build: '46',
        platform: 'ios',
        createdAt: new Date(),
        screenshots: [
          new File(['one'], 'a', { type: 'image/png' }),
          new File(['two'], 'b', { type: 'image/jpeg' }),
        ],
      },
      io,
    );
    expect(io.fetch).not.toHaveBeenCalled();
    expect(io.smtp).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        from: sender.from,
        to,
        subject: '[App 反馈][建议] ' + email,
        replyTo: email,
        text: expect.stringContaining('student-id'),
        attachments: [
          { filename: 'screenshot-1.png', contentType: 'image/png', content: Buffer.from('one') },
          { filename: 'screenshot-2.jpg', contentType: 'image/jpeg', content: Buffer.from('two') },
        ],
      }),
    );
  });
});
