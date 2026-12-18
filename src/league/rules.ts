import type { SlotKey } from './data';

// Labels and limits for the league settings. The database checks the same limits (check_settings).

export const SCORING_FIELDS: [key: string, label: string][] = [
  ['pass_yd', 'Passing yards (per yard)'], ['pass_td', 'Passing TD'], ['pass_int', 'Interception thrown'], ['pass_2pt', 'Passing 2-pt conversion'],
  ['rush_yd', 'Rushing yards (per yard)'], ['rush_td', 'Rushing TD'], ['rush_2pt', 'Rushing 2-pt conversion'],
  ['rec', 'Reception'], ['rec_yd', 'Receiving yards (per yard)'], ['rec_td', 'Receiving TD'], ['rec_2pt', 'Receiving 2-pt conversion'],
  ['te_rec_bonus', 'Extra per TE reception'], ['ret_td', 'Kick or punt return TD'], ['fum_lost', 'Fumble lost'],
];

/** The presets differ only in points per reception. */
export const SCORING_PRESETS: [name: string, reception: number][] = [['PPR', 1], ['Half PPR', 0.5], ['Standard', 0]];

export const SLOT_FIELDS: [key: SlotKey, label: string, max: number, hint?: string][] = [
  ['QB', 'QB', 5], ['RB', 'RB', 6], ['WR', 'WR', 6], ['TE', 'TE', 4],
  ['FLEX', 'Flex', 6, 'RB, WR or TE'], ['SUPERFLEX', 'Superflex', 3, 'QB, RB, WR or TE'],
  ['BN', 'Bench', 40], ['IR', 'IR', 10], ['TAXI', 'Taxi squad', 10, 'First- and second-year players'],
];

export const SETTING_LABELS: Record<string, string> = {
  name: 'League name',
  ...Object.fromEntries(SCORING_FIELDS),
  ...Object.fromEntries(SLOT_FIELDS.map(([key, label]) => [key, `${label} slots`])),
};
