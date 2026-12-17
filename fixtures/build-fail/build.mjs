// CAL-7 failed-build scenario (R→X2): replaces build.mjs and exits non-zero on purpose.
console.error('CAL-7 planted build failure');
process.exit(1);
