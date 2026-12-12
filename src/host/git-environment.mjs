// The native launch environment can forward the Git override count without
// its indexed key/value pairs. Start plugin Git commands with a complete,
// empty override list. Repository and user configuration still apply.
export const gitEnvironment = Object.freeze({
  GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
});
