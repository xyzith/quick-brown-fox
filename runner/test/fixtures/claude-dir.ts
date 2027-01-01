/** The CLAUDE_CONFIG_DIR this test process was started with; importing this file unsets it. */
export const outerClaudeDir = process.env.CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CONFIG_DIR;
