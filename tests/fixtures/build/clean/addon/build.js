// Zero-dependency stand-in for an addon build: copies each component of src/
// into dist/ under the names the Shoptet boilerplate produces.
const fs = require('fs');
const path = require('path');

// The workflow must pass `--env production`. Each package manager forwards it
// differently, so refuse to build without it rather than silently producing a
// development build.
const args = process.argv.slice(2);
if (args.indexOf('--env') === -1 || args[args.indexOf('--env') + 1] !== 'production') {
  console.error(`build.js: expected "--env production", got: ${JSON.stringify(args)}`);
  process.exit(1);
}

// Says which package manager binary actually ran the build.
console.log(`fixture-build-agent: ${process.env.npm_config_user_agent}`);

const outputs = { 'script.js': ['scripts', 'js'], 'style.css': ['styles', 'css'] };
fs.rmSync('dist', { recursive: true, force: true });
fs.mkdirSync('dist');
for (const component of fs.readdirSync('src')) {
  for (const [source, [prefix, extension]] of Object.entries(outputs)) {
    const from = path.join('src', component, source);
    if (fs.existsSync(from)) {
      fs.copyFileSync(from, path.join('dist', `${prefix}.${component}.min.${extension}`));
    }
  }
}
