import eslintConfigSnordianH5P from 'eslint-config-snordian-h5p';

export default [
  eslintConfigSnordianH5P.configs['flat/recommended'],
  {
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Tests use literal ports, status codes and sizes; the JSDoc Buffer type is a global, not imported.
    files: ['test/**/*.js'],
    rules: {
      'no-magic-numbers': 'off',
      'jsdoc/no-undefined-types': 'off',
    },
  },
];
