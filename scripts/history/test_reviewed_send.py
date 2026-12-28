"""Private guard-3 boundary, synthetic callbacks only. No launcher or archive writes."""
import hashlib
import json
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from archive import normalize
from send import confirm_separate
from send_status import reviewed_revision


class SeparateTests(unittest.TestCase):
    def test_revision_uses_complete_collector_graph(self):
        cid, head = str(uuid4()), str(uuid4())
        data = dict(conversation_id=cid, current_node=head, mapping={
            head: dict(id=head, parent=None, message=dict(id=head, author=dict(role='assistant'),
                       status='finished_successfully', content=dict(content_type='text', parts=['answer']))),
        })
        first = reviewed_revision(json.dumps(data))
        self.assertEqual(first, normalize(data)[2])
        data['mapping'][str(uuid4())] = dict(parent=head, message=None)
        self.assertNotEqual(first, reviewed_revision(json.dumps(data)))
        data['mapping'][head]['message']['status'] = 'pending'
        with self.assertRaises(ValueError):
            reviewed_revision(json.dumps(data))
        with self.assertRaises(ValueError):
            reviewed_revision('{"id":"one","id":"two"}')

    def setUp(self):
        self.host = Mock()
        self.thread, self.token, self.text = 'a'*64, str(uuid4()), "Fresh 🌱\ntext"
        self.tx = 'b'*64
        self.snap = dict(guard=3, thread=self.thread, account='c'*64, conversation=str(uuid4()),
                         candidate_hash=hashlib.sha256(self.text.encode()).hexdigest(),
                         active=dict(transaction='d'*64))
        self.review = dict(snapshot=self.snap, issued=1000, expires=121000, binding='e'*64)
        self.host.review_for.return_value = self.review
        self.host.confirm_new_only.return_value = ('claimed', self.tx)
        self.enterContext(patch('time.time_ns', return_value=2000*1000000))

    def submit(self):
        return confirm_separate(self.host, self.thread, self.token, self.text)

    def test_claim_only_and_exact_receipt_after_lost_reply(self):
        self.host.dispatch_separate.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            self.submit()
        self.host.confirm_new_only.return_value = ('status_only', self.tx)
        self.assertEqual(self.submit(), ('status_only', self.tx))
        self.host.dispatch_separate.assert_called_once_with(
            dict(version=1, accountKey=self.snap['account'], conversationId=self.snap['conversation'],
                 transactionId=self.tx, text=self.text),
            dict(operation='claimed', token=self.token, issued=1000, expires=121000,
                 transaction=self.tx, binding=self.review['binding']))

    def test_no_downgrade_or_ordinary_send(self):
        for result in [('claimed', 'd'*64), ('other', self.tx), ('claimed', None)]:
            self.host.confirm_new_only.return_value = result
            with self.assertRaises(ValueError):
                self.submit()
        self.host.dispatch_separate.assert_not_called()

    def test_invalid_review_precedes_claim(self):
        for obj, change in [(self.snap, dict(guard=2)), (self.snap, dict(thread='e'*64)),
                            (self.snap, dict(candidate_hash='0'*64)), (self.review, dict(expires=1999)),
                            (self.review, dict(issued=3000)), (self.review, dict(expires=121001))]:
            with patch.dict(obj, change), self.assertRaises(ValueError):
                self.submit()
        self.host.confirm_new_only.assert_not_called()
        self.host.dispatch_separate.assert_not_called()
