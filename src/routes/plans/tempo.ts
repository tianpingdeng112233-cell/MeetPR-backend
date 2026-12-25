import type { Tempo } from '../../db/types';
import type { PreferredLocale } from '../../i18n/locale';

function describePhase(phase: string, seconds: number, chinese: boolean) {
  if (seconds > 0) return chinese ? `${phase}${String(seconds)}秒` : `${phase} ${String(seconds)}s`;
  if (chinese) {
    const pause = /(?:暂停|暫停|停顿|停頓|停住|停留|停)$/u;
    return pause.test(phase) ? phase.replace(pause, '不停') : phase.replace(/^控制(?=.)/u, '');
  }
  return /^pause/i.test(phase)
    ? phase.replace(/^pause/i, 'no pause')
    : phase.replace(/^controlled /i, '');
}

export function formatTempo(tempo: Tempo, locale?: PreferredLocale) {
  const label = tempo.map((item) => item.seconds).join('-');
  const names = tempo.flatMap(({ phase }) => (phase === null ? [] : [phase]));
  // Without a named phase only the legacy hint needs a language.
  const chinese = names.length
    ? names.some((name) => /\p{Script=Han}/u.test(name))
    : locale !== 'en';
  const text =
    tempo
      .flatMap(({ phase, seconds }) =>
        phase === null ? [] : [describePhase(phase, seconds, chinese)],
      )
      .join(chinese ? '，' : ', ') || null;
  const prefix = chinese ? `节奏 ${label}` : `Tempo ${label}`;
  let hint = prefix;
  if (tempo.length === 1) {
    if (text) hint = text;
    else if (label !== '0') hint += chinese ? ' 秒' : 's';
  } else if (text) {
    hint += (chinese ? '：' : ': ') + text;
  }
  return { tempo_label: label, tempo_text: text, legacy_hint: hint };
}
