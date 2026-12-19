const webpack = require('webpack');
const path = require('node:path');
const nodeExternals = require('webpack-node-externals');
const ForkTsCheckerWebpackPlugin = require('fork-ts-checker-webpack-plugin');
const TsconfigPathsPlugin = require('tsconfig-paths-webpack-plugin');
const { RunScriptWebpackPlugin } = require('run-script-webpack-plugin');
const swcDefaultConfig = require('@nestjs/cli/lib/compiler/defaults/swc-defaults').swcDefaultsFactory().swcOptions;

const tsconfig = 'tsconfig.json';
const rootDir = path.resolve(__dirname, '..', '..');
const entryFile = path.resolve(__dirname, 'src', 'main.ts');
const workerEntryFile = path.resolve(__dirname, 'src', 'rooms', 'host', 'sim-worker.ts');
const hmrFile = 'webpack/hot/poll?100';

module.exports = env => {
  const isProduction = env.production !== 'undefined' && env.production === true;
  const isDev = !isProduction;

  console.log(`Running in ${isProduction ? 'production' : 'development'} mode`);

  const mode = isProduction ? 'production' : 'development';
  const devtool = isProduction ? false : 'inline-source-map';
  const outDir = isProduction ? 'build' : 'dist';
  // One sim-room worker thread per room: the worker entry is emitted next to
  // main.js and resolved at runtime (see SimRoomLauncher).
  const entry = {
    main: isDev ? [hmrFile, entryFile] : entryFile,
    'sim-worker': workerEntryFile,
  };
  const nodeExternalsOptions = {
    modulesDir: path.resolve(rootDir, 'node_modules'),
    ...(isDev && { allowlist: [hmrFile] }),
  };

  return {
    entry: entry,
    optimization: {
      minimize: isProduction,
    },
    target: 'node',
    mode,
    devtool,
    externals: [nodeExternals(nodeExternalsOptions)],
    ignoreWarnings: [/^(?!CriticalDependenciesWarning$)/],
    externalsPresets: {
      node: true,
    },
    module: {
      rules: [
        {
          test: /.tsx?$/,
          use: {
            loader: 'swc-loader',
            options: swcDefaultConfig,
          },
          exclude: /node_modules/,
        },
      ],
    },
    resolve: {
      modules: [
        path.resolve(__dirname, '..', '..', '/**/node_modules'),
        path.resolve(__dirname, '..', '..', 'node_modules'),
        path.resolve(__dirname, 'node_modules'),
        'node_modules',
      ],
      extensions: ['.tsx', '.ts', '.js'],
      plugins: [new TsconfigPathsPlugin({ configFile: path.resolve(rootDir, 'tsconfig.base.json') })],
    },
    plugins: [
      new webpack.IgnorePlugin({
        checkResource(resource) {
          const lazyImports = [
            '@nestjs/microservices',
            '@nestjs/microservices/microservices-module',
            '@nestjs/websockets',
            '@nestjs/platform-socket.io',
            '@nestjs/websockets/socket-module',
            '@nestjs/platform-express',
            'cache-manager',
            'class-validator',
            'class-transformer',
          ];

          if (!lazyImports.includes(resource)) {
            return false;
          }
          try {
            require.resolve(resource);
          } catch (err) {
            return true;
          }
          return false;
        },
      }),
      new ForkTsCheckerWebpackPlugin({
        typescript: {
          configFile: tsconfig,
        },
      }),
      ...(isDev
        ? [
            new webpack.HotModuleReplacementPlugin(),
            new webpack.WatchIgnorePlugin({ paths: [/\.js$/, /\.d\.ts$/] }),
            new RunScriptWebpackPlugin({ name: 'main.js', autoRestart: true }),
          ]
        : []),
    ],
    output: {
      path: path.join(rootDir, outDir),
      filename: '[name].js',
      sourceMapFilename: '[name].js.map',
      clean: true,
    },
  };
};
