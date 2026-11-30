// A `.js` file with JSX and a `/* global */` comment (CZ3TDR1-968 with
// CZ3TDR1-979/982, Roman on #29 / #30): the comment is tokenized as JSX, so
// the redundant `shoptet` entry is no no-redeclare blocker and the unused
// `myRuntime` entry is no no-unused-vars blocker. The apostrophe in the JSX
// text makes a plain-JS tokenizer fail, which would switch both filters off.
/* global shoptet, myRuntime */
export const E = () => <p>Don't panic, {shoptet.config.name}</p>;
