"""Exercise the real CLI lock and publication path with an in-memory history transport."""
import io
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import cli
from archive import Archive
from bridge_feed import read_feed
from test_archive import ID, ID2, KEY, conversation, envelope, node

WITHDRAW = 'Leave this chat out of Coastal Atlas.'


def detail(update, *, partial=False, text=WITHDRAW):
    data = conversation()
    data['mapping']['u']['message']['content']['parts'] = ['File this chat under Coastal Atlas.']
    data['update_time'] = update
    if text:
        data['mapping']['owner'] = node('owner', 'user', text, 'a')
        data['mapping']['answer'] = node('answer', 'assistant', 'OK', 'owner',
                                         status='in_progress' if partial else 'finished_successfully')
        data['current_node'] = 'answer'
    return data


class Publication(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.sidecar = self.root / 'bridge-progress' / (ID + '.json')
        with closing(Archive(self.root)) as archive:
            self.original = archive.ingest(envelope(detail(1100, text=None)))['revision']
            archive.set_meta('watermark', '1100')

    def run_cli(self, data, listed=1200, *, account=KEY, capture=False, before_read=None):
        requests = []

        class Local:
            def open(self, req, timeout):
                query = json.loads(req.data)
                requests.append(query['operation'])
                if before_read:
                    before_read()
                if query['operation'] == 'list':
                    response = envelope(dict(offset=0, items=[dict(id=ID, update_time=listed)]))
                elif query == dict(operation='conversation', id=ID):
                    response = envelope(data, account)
                else:
                    raise AssertionError(query)
                return io.BytesIO(json.dumps(response).encode())

        def init(client, descriptor, progress_root=None):
            client.progress_root = progress_root
            client.opener = Local()
            client.endpoint, client.token = 'https://fixture.invalid', 'fixture'

        args = ['capture', '--id', ID] if capture else ['sync', '--bridge-progress', '--max-batches', '5']
        with patch.object(cli.Client, '__init__', init), redirect_stdout(io.StringIO()) as out, \
                patch.object(sys, 'argv', ['cli', '--archive', str(self.root), *args]):
            result = cli.main()
        self.assertEqual(requests, ['conversation'] if capture else ['list', 'conversation'])
        return result, json.loads(out.getvalue())

    def state(self):
        with closing(sqlite3.connect((self.root / 'archive.sqlite3').as_uri() + '?mode=ro', uri=True)) as db:
            pending = db.execute('SELECT id,account_key,source_update FROM unfinished_reads').fetchall()
            revision = db.execute('SELECT revision FROM conversations WHERE id=?', (ID,)).fetchone()[0]
            return pending, revision

    def pending(self):
        self.assertEqual(self.state(), ([(ID, KEY, 1200)], self.original))

    def test_two_rejected_details_preserve_visible_withdrawal_until_verified(self):
        for partial in (True, False):
            code, result = self.run_cli(detail(1199.95, partial=partial))
            self.assertEqual(code, 2)
            self.assertIn('older than its history entry', result['errors'][0]['error'])
            self.pending()
            current = read_feed(self.root)['conversations'][0]
            self.assertTrue(current['running'])
            self.assertEqual(current['messages'][-1]['text'], WITHDRAW)
            if partial:
                saved = self.sidecar.read_bytes()
            else:
                self.assertEqual(saved, self.sidecar.read_bytes())
        self.assertEqual(self.run_cli(detail(1200))[0], 0)
        pending, revision = self.state()
        self.assertFalse(pending)
        self.assertNotEqual(revision, self.original)
        self.assertFalse(self.sidecar.exists())
        current = read_feed(self.root)['conversations'][0]
        self.assertIn(WITHDRAW, [m['text'] for m in current['messages']])
        self.assertFalse(current.get('running'))

    def test_wrong_account_conversation_and_branch_cannot_settle(self):
        self.run_cli(detail(1200, partial=True))
        before = self.sidecar.read_bytes()
        for data, account in [(detail(1200), 'b' * 64), (dict(detail(1200), conversation_id=ID2), KEY),
                              (detail(1201, text='Replace that turn'), KEY), (detail(1200, text=None), KEY)]:
            with self.subTest(account=account, cid=data['conversation_id']):
                self.assertEqual(self.run_cli(data, account=account)[0], 2)
                self.pending()
                self.assertEqual(self.sidecar.read_bytes(), before)

    def test_capture_and_regressed_listing_cannot_override_prior_floor(self):
        self.run_cli(detail(1199, partial=True))
        self.assertEqual(self.run_cli(detail(1199), listed=1199)[0], 2)
        with self.assertRaises(ValueError):
            self.run_cli(detail(1199), capture=True)
        with self.assertRaises(ValueError):
            self.run_cli(dict(detail(1200), conversation_id=ID2), capture=True)
        self.pending()
        self.assertEqual(self.run_cli(detail(1200), capture=True)[0], 0)
        self.assertEqual(self.state()[0], [])

    def test_interrupted_sidecar_publication_restarts_with_durable_veto(self):
        def fail(*args):
            self.pending()  # A separate read-only connection already sees the committed marker.
            raise OSError('fixture interrupted before rename')

        with patch('bridge_progress.publish_progress', side_effect=fail):
            with self.assertRaisesRegex(OSError, 'interrupted'):
                self.run_cli(detail(1200, partial=True))
        self.assertFalse(self.sidecar.exists())
        self.pending()
        self.assertEqual(self.run_cli(detail(1200))[0], 0)
        self.assertEqual(self.state()[0], [])

    def test_writer_process_exit_before_rename_releases_lock_but_not_veto(self):
        child = """
import os, sys
from pathlib import Path
from unittest.mock import patch
from test_publication import Publication, detail
fixture = Publication()
fixture.root = Path(sys.argv[1])
with patch('bridge_progress.os.replace', side_effect=lambda *_: os._exit(79)):
    fixture.run_cli(detail(1200, partial=True))
"""
        result = subprocess.run([sys.executable, '-B', '-c', child, str(self.root)],
                                cwd=Path(__file__).parent, timeout=10)
        self.assertEqual(result.returncode, 79)
        self.pending()
        self.assertFalse(self.sidecar.exists())
        self.assertEqual(self.run_cli(detail(1200, text=None))[0], 2)
        self.pending()
        self.assertEqual(self.run_cli(detail(1200))[0], 0)
        self.assertFalse(self.state()[0])

    def test_failed_completion_retains_marker_and_exact_sidecar(self):
        self.run_cli(detail(1200, partial=True))
        before = self.sidecar.read_bytes()
        with closing(sqlite3.connect(self.root / 'archive.sqlite3')) as db:
            db.execute("""CREATE TRIGGER fail BEFORE UPDATE ON conversations
                          BEGIN SELECT RAISE(ABORT,'interrupted'); END""")
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'interrupted'):
                self.run_cli(detail(1200))
            self.pending()
            self.assertEqual(self.sidecar.read_bytes(), before)
            db.execute('DROP TRIGGER fail')
        self.assertEqual(self.run_cli(detail(1200))[0], 0)
        self.assertFalse(self.state()[0])

    def test_interruption_after_commit_withholds_until_verified_cleanup(self):
        self.run_cli(detail(1200, partial=True))
        with patch('bridge_progress.retire_progress', side_effect=OSError('after commit')):
            with self.assertRaisesRegex(OSError, 'after commit'):
                self.run_cli(detail(1200))
        self.assertTrue(self.sidecar.exists())
        self.assertEqual(self.state()[0], [(ID, KEY, 1200)])
        saved = read_feed(self.root)['conversations'][0]
        self.assertFalse(saved.get('running'))
        self.assertIn(WITHDRAW, [m['text'] for m in saved['messages']])
        self.assertEqual(self.run_cli(detail(1200), capture=True)[0], 0)
        self.assertEqual(self.state()[0], [])
        self.assertFalse(self.sidecar.exists())

    def test_replaced_progress_file_is_not_deleted(self):
        self.run_cli(detail(1200, partial=True))
        replacement = self.sidecar.read_bytes() + b' '
        self.sidecar.write_bytes(replacement)
        self.assertEqual(self.run_cli(detail(1200))[0], 2)
        self.assertEqual(self.run_cli(detail(1201, partial=True))[0], 2)
        self.pending()
        self.assertEqual(self.sidecar.read_bytes(), replacement)

    def test_interrupted_second_publication_can_settle_with_verified_completion(self):
        self.run_cli(detail(1200, partial=True))
        prior = self.sidecar.read_bytes()
        with patch('bridge_progress.publish_progress', side_effect=OSError('interrupted replacement')):
            with self.assertRaisesRegex(OSError, 'interrupted replacement'):
                self.run_cli(detail(1201, partial=True))
        self.assertEqual(self.sidecar.read_bytes(), prior)
        self.assertEqual(self.run_cli(detail(1200))[0], 2)
        self.assertEqual(self.run_cli(detail(1201))[0], 0)
        self.assertEqual(self.state()[0], [])
        self.assertFalse(self.sidecar.exists())

    def test_competing_writer_cannot_enter_during_publication(self):
        import bridge_progress
        publish = bridge_progress.publish_progress
        entered = []

        def contend(*args):
            self.pending()
            with self.assertRaisesRegex(RuntimeError, 'Another collector'):
                self.run_cli(detail(1200), before_read=lambda: self.fail('transport reached'))
            entered.append(True)
            publish(*args)

        with patch.object(bridge_progress, 'publish_progress', side_effect=contend):
            self.run_cli(detail(1200, partial=True))
        self.assertEqual(entered, [True])
        self.pending()
        self.assertEqual(self.run_cli(detail(1200))[0], 0)

    def test_legacy_upgrade_withholds_existing_records_without_advancing_checkpoint(self):
        with closing(sqlite3.connect(self.root / 'archive.sqlite3')) as db, db:
            db.execute("DELETE FROM meta WHERE key='progress_publication'")
            db.execute('DROP TABLE unfinished_reads')
        with closing(Archive(self.root)) as archive:
            self.assertEqual(archive.meta('watermark'), '1100')
            self.assertEqual(self.state(), ([(ID, KEY, 1100)], self.original))
        self.assertEqual(self.run_cli(detail(1200))[0], 0)
        self.assertEqual(self.state()[0], [])

    def test_unrelated_capture_never_resolves_pending_id(self):
        self.run_cli(detail(1200, partial=True))
        with closing(Archive(self.root)) as archive:
            archive.ingest(envelope(dict(detail(1300), conversation_id=ID2)), expected_id=ID2)
        self.pending()

    def test_other_producer_table_is_not_adopted(self):
        with closing(sqlite3.connect(self.root / 'archive.sqlite3')) as db, db:
            db.execute("DELETE FROM meta WHERE key='progress_publication'")
            db.execute('DROP TABLE unfinished_reads')
            db.execute('CREATE TABLE unfinished_reads(id TEXT PRIMARY KEY, retry_at REAL)')
            db.execute('INSERT INTO unfinished_reads VALUES(?,?)', (ID, 1300))
        with self.assertRaisesRegex(ValueError, 'Incompatible progress producer'):
            Archive(self.root)
        with closing(sqlite3.connect(self.root / 'archive.sqlite3')) as db:
            self.assertEqual(db.execute('SELECT * FROM unfinished_reads').fetchall(), [(ID, 1300)])
