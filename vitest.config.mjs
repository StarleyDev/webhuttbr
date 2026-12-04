import { defineConfig } from 'vitest/config';

// Só os testes do projeto: worktrees em .claude/ (e outras cópias) têm o próprio tests/.
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'] },
});
