// A trimmed version of the Shoptet addon boilerplate config: one entry per
// src/ component, scripts and styles emitted side by side into dist/.
import path from 'path';
import MiniCssExtractPlugin from 'mini-css-extract-plugin';

export default (env) => {
  // Each package manager forwards `--env production` differently — refuse to
  // build without it rather than silently producing a development build.
  if (env.production !== true) {
    throw new Error(`webpack.config.js: expected "--env production", got: ${JSON.stringify(env)}`);
  }
  return {
    mode: 'production',
    devtool: false,
    entry: {
      footer: ['./src/footer/script.js', './src/footer/style.less'],
      header: ['./src/header/script.js', './src/header/style.less'],
    },
    output: {
      path: path.resolve(process.cwd(), 'dist'),
      filename: 'scripts.[name].min.js',
      clean: true,
    },
    plugins: [new MiniCssExtractPlugin({ filename: 'styles.[name].min.css' })],
    module: {
      rules: [
        { test: /\.less$/, use: [MiniCssExtractPlugin.loader, 'css-loader', 'less-loader'] },
      ],
    },
  };
};
