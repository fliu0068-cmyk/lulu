"""Offline tests. Only temporary dummy listeners are ever started or stopped."""
import contextlib
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import switch


class SwitchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.logs = []
        self.children = []
        lab = self.root / 'isolated'
        original = self.root / 'baseline'
        lab.mkdir()
        original.mkdir()
        for cwd, name in [(lab, 'lab-dummy.mjs'), (original, 'base-dummy.mjs')]:
            (cwd / name).write_text('console.log("微信轮询已连通"); setInterval(()=>{},5000);')
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.multiple(switch, LAB=lab, WX=original, STATE=self.root,
            INTERVAL=.08, TIMEOUT=2, COMMANDS={'test':['node','lab-dummy.mjs'],
            'original':['node','base-dummy.mjs','preview']}))
        self.check = self.stack.enter_context(patch.object(switch,'preflight'))
        launch = subprocess.Popen
        def spawn(*args,**kwargs):
            p = launch(*args,**kwargs)
            if kwargs.get('start_new_session'):
                self.children.append(p)
                self.logs.append(Path(kwargs['stdout'].name))
            return p
        self.stack.enter_context(patch.object(subprocess, 'Popen', side_effect=spawn))
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for p in self.children:
            if p.poll() is None:
                p.terminate()
            p.wait(timeout=3)
        for log in self.logs:
            log.unlink()

    def test_timeout_reaps_failed_process_and_falls_back(self):
        (switch.LAB / 'lab-dummy.mjs').write_text('setInterval(()=>{},5000);')
        with self.assertRaisesRegex(switch.SwitchError, '超时.*已恢复 original'):
            switch.switch('test')
        self.assertIsNotNone(self.children[0].poll())
        self.assertEqual(switch.find(), [(self.children[1].pid,'original')])

    def test_lock_and_preflight_fail_closed(self):
        with switch.locked(), self.assertRaisesRegex(switch.SwitchError,'已有切换'):
            switch.switch('test')
        self.check.side_effect = switch.SwitchError('preflight')
        with self.assertRaisesRegex(switch.SwitchError,'preflight'):
            switch.switch('restart')
        self.assertFalse(self.children)

    def test_normal_restart_and_restore(self):
        switch.switch('test')
        switch.switch('test')
        self.assertEqual(len(self.children),1)
        # Reap children in this test process as a normal launcher's parent would.
        find = switch.find
        def reap():
            for p in self.children:
                p.poll()
            return find()
        with patch.object(switch,'find',side_effect=reap):
            switch.switch('restart')
            switch.switch('original')
        self.assertEqual(switch.find(),[(self.children[2].pid,'original')])

    def test_reverse_fallback_and_two_failures(self):
        with patch.object(switch,'find',return_value=[(2,'test')]), patch.object(switch,'stop_existing'), \
             patch.object(switch,'start',side_effect=[switch.SwitchError('failed'),None]) as launch:
            with self.assertRaisesRegex(switch.SwitchError,'已恢复 test'):
                switch.switch('original')
            self.assertEqual([x.args for x in launch.call_args_list],[('original',),('test',)])
        with patch.object(switch,'find',return_value=[]), patch.object(switch,'start',side_effect=switch.SwitchError('failed')):
            with self.assertRaisesRegex(switch.SwitchError,'回退也失败'):
                switch.switch('test')

    def test_old_listener_timeout_never_starts_replacement(self):
        with patch.object(switch,'find',return_value=[(2,'original')]), patch.object(switch.os,'kill'), \
             patch.object(switch,'TIMEOUT',.05):
            with self.assertRaisesRegex(switch.SwitchError,'尚未退出'):
                switch.switch('test')
        self.assertFalse(self.children)

    def test_early_exit_never_counts_as_healthy(self):
        (switch.LAB/'lab-dummy.mjs').write_text('console.log("微信轮询已连通");process.exit(1)')
        with self.assertRaisesRegex(switch.SwitchError,'已恢复 original'):
            switch.switch('test')

    def test_concurrent_listener_refused(self):
        with patch.object(switch,'find',return_value=[(1,'original'),(2,'test')]):
            with self.assertRaisesRegex(switch.SwitchError,'多个监听'):
                switch.switch('test')
        self.assertFalse(self.children)


if __name__ == '__main__':
    unittest.main()
