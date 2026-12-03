"""Controle van de reviewkoppeling zonder netwerk, modelaanroep of echte projectwijzigingen."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
sys.dont_write_bytecode = True
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('claude_review', Path(__file__).resolve().parents[1] / 'scripts/claude-review.py')
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)

class ReviewTest(unittest.TestCase):
    def test_private_paths_excluded(self):
        for name in ['.env.local', '.env.example', 'logs/answers.jsonl', '.claude/settings.json', '../secret.ts', '/secret.ts', 'node_modules/test.js']:
            self.assertFalse(review.allowed(name), name)
        self.assertTrue(review.allowed('lib/ai.ts'))
        self.assertTrue(review.allowed('scripts/claude-review.py'))

    def execute(self, root, calls, fail=False, dry=False, handoff=False, needs_action=True):
        def fake_run(args, cwd, env, timeout=120):
            self.assertNotIn('TAVILY_API_KEY', env)
            self.assertNotIn('GROQ_API_KEY', env)
            if args[:2] == ['git', 'ls-files']:
                return subprocess.CompletedProcess(args, 0, 'a.ts\0.env.local\0')
            if args[:2] == ['git', 'diff']:
                return subprocess.CompletedProcess(args, 0, 'diff --git a/a.ts b/a.ts\n')
            if args[0] == '/fake/codex':
                calls.append(args)
                self.assertFalse((cwd / '.env.local').exists())
                self.assertIn('--ignore-user-config', args)
                self.assertIn('--ephemeral', args)
                self.assertEqual(args[args.index('--sandbox') + 1], 'read-only')
                if not fail:
                    Path(args[args.index('-o') + 1]).write_text(json.dumps({'needs_action': needs_action, 'report': 'Getest nep-reviewrapport.'}))
                return subprocess.CompletedProcess(args, 1 if fail else 0, '')
            return subprocess.CompletedProcess(args, 0, 'Controle geslaagd.')
        with patch.object(review, 'ROOT', root), patch.object(review, 'OUT', root / '.codex-review'), \
             patch.object(review, 'run', fake_run), patch.object(review.shutil, 'which', return_value='/fake/codex'), \
             patch('sys.argv', ['claude-review.py', '--dry-run' if dry else '--manual'] + (['--handoff'] if handoff else [])), \
             patch.dict('os.environ', {'TAVILY_API_KEY': 'dummy', 'GROQ_API_KEY': 'dummy'}), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            review.main()

    def test_snapshot_review_and_deduplication(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'a.ts').write_text('export const a = 1;')
            (root / '.env.local').write_text('DUMMY_PRIVATE_FILE=not-for-review')
            calls = []
            self.execute(root, calls)
            self.assertEqual(len(calls), 1)
            self.assertIn('nep-reviewrapport', (root / '.codex-review/latest.txt').read_text())
            self.execute(root, calls)
            self.assertEqual(len(calls), 1)
            (root / 'a.ts').write_text('export const a = 2;')
            self.execute(root, calls)
            self.assertEqual(len(calls), 2)

    def test_failed_review_does_not_mark_success(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'a.ts').write_text('export const a = 1;')
            with self.assertRaises(RuntimeError):
                self.execute(root, [], fail=True)
            self.assertFalse((root / '.codex-review/fingerprint').exists())
            self.assertFalse((root / '.codex-review/latest.txt').exists())

    def test_handoff_wakes_claude_only_when_action_needed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'a.ts').write_text('export const a = 1;')
            with self.assertRaises(SystemExit) as outcome:
                self.execute(root, [], handoff=True)
            self.assertEqual(outcome.exception.code, 2)
            self.assertTrue((root / '.codex-review/claude-next.txt').is_file())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'a.ts').write_text('export const a = 1;')
            self.execute(root, [], handoff=True, needs_action=False)
            self.assertIn('Geen herstelopdracht', (root / '.codex-review/claude-next.txt').read_text())

    def test_handoff_has_boundaries_and_revalidation(self):
        text = review.handoff_text('abcdef123456')
        self.assertIn('nog geldt in de huidige code', text)
        self.assertIn('regressietest', text)
        self.assertIn('.env.local niet', text)
        self.assertIn('commit/push niet', text)

    def test_dry_run_does_not_start_codex(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'a.ts').write_text('export const a = 1;')
            calls = []
            self.execute(root, calls, dry=True)
            self.assertEqual(calls, [])
            self.assertFalse((root / '.codex-review/latest.txt').exists())

if __name__ == '__main__':
    unittest.main()
