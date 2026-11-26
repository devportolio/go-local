'use strict';
// Colours for go-local's terminal output. Off when the output is not a terminal (a pipe or a
// log file) or NO_COLOR is set; FORCE_COLOR=1 turns them on anyway.
const enabled = process.env.NO_COLOR
  ? false
  : process.env.FORCE_COLOR
    ? process.env.FORCE_COLOR !== '0'
    : Boolean(process.stdout.isTTY);

const paint = (open, close) => (text) => (enabled ? `\x1b[${open}m${text}\x1b[${close}m` : String(text));

module.exports = {
  bold: paint(1, 22),
  dim: paint(2, 22),
  red: paint(31, 39),
  green: paint(32, 39),
  yellow: paint(33, 39),
  cyan: paint(36, 39),
  link: (text) => paint(1, 22)(paint(36, 39)(text)),
};
