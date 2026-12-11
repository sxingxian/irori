/* Utility layers: what each kind is called, its colour and the height its lines run at (on the same
   1.2-tall wall scale as the furniture). The hub checks kinds and sources against the same keys. */
export const UL = {
  water: { n: 'Cold water', d: 'Cold water pipes', c: '--u-water', y: 0.3, point: 'Main water stop valve' },
  hot: { n: 'Hot water', d: 'Hot water pipes', c: '--u-hot', y: 0.38, point: 'Water heater' },
  drain: { n: 'Drains', d: 'Waste pipes and floor traps', c: '--u-drain', y: 0.06, point: 'Drain cleanout' },
  power: { n: 'Power', d: 'Circuits from the breaker board', c: '--u-power', y: 1.12, point: 'Breaker board' },
  data: { n: 'Network', d: 'Fibre and Ethernet cables', c: '--u-data', y: 1.02, point: 'Network cabinet' },
  air: { n: 'Aircon', d: 'Refrigerant pipes and condensate drains', c: '--u-air', y: 1.18, point: 'Aircon isolator' },
  gas: { n: 'Gas', d: 'Gas from the meter', c: '--u-gas', y: 0.55, point: 'Gas valve' },
};
export const SOURCES = { drawing: 'From the renovation drawing', estimated: 'Estimated, not checked', checked: 'Checked on site' };
