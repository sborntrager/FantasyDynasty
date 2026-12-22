import type { Rules, SlotKey } from './data';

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

export const WAIVER_TYPES: [value: Rules['waiver_type'], label: string][] = [['rolling', 'Rolling list'], ['faab', 'FAAB bids']];
export const REVIEW_TYPES: [value: Rules['trade_review'], label: string][] = [['none', 'None'], ['commissioner', 'Commissioner'], ['vote', 'League vote']];

/** Whole-number rules: label, lowest, highest, hint. */
export const RULE_NUMBERS: [key: keyof Rules, label: string, min: number, max: number, hint?: string][] = [
  ['faab_budget', 'FAAB budget ($)', 0, 1000], ['waiver_days', 'Days on waivers', 0, 7, '0 = dropped players are free agents right away'],
  ['weekly_adds', 'Adds per week', 0, 50, '0 = no limit. Weeks start Wednesday'], ['season_adds', 'Adds per season', 0, 500, '0 = no limit'],
  ['review_days', 'Review days', 1, 7], ['veto_votes', 'Votes to veto', 1, 11],
  ['draft_rounds', 'Rookie draft rounds', 1, 10, 'Picks exist for the next three drafts'],
  ['regular_weeks', 'Regular season weeks', 1, 17, 'Fantasy weeks follow NFL weeks, starting with week 1'],
  ['battle_clock', 'Pick clock (seconds)', 15, 300],
];

/** Playoff sizes; 6 gives the top 2 seeds a first-round bye. */
export const PLAYOFF_SIZES: Rules['playoff_teams'][] = [2, 4, 6, 8];

export const RULE_LABELS: Record<keyof Rules, string> = {
  waiver_type: 'Waivers', trade_review: 'Trade review', trade_deadline: 'Trade deadline',
  playoff_teams: 'Playoff teams', consolation: 'Consolation bracket', battle: 'Sunday Battle', battle_time: 'Sunday Battle draft time',
  ...Object.fromEntries(RULE_NUMBERS.map(([key, label]) => [key, label.replace(' ($)', '')])) as Record<string, string>,
  battle_clock: 'Sunday Battle pick clock',
} as Record<keyof Rules, string>;

/** How rule values read in the activity log. */
export const RULE_VALUES: Record<string, string> = {
  rolling: 'rolling list', faab: 'FAAB bids', none: 'none', commissioner: 'commissioner', vote: 'league vote',
};

export const SETTING_LABELS: Record<string, string> = {
  name: 'League name',
  ...Object.fromEntries(SCORING_FIELDS),
  ...Object.fromEntries(SLOT_FIELDS.map(([key, label]) => [key, `${label} slots`])),
  ...RULE_LABELS,
};
