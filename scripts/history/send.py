#!/usr/bin/env python3
"""Send one saved-conversation request from stdin; never put prompts or credentials in argv."""
import argparse
import json
import sys
import urllib.error
import urllib.request
from cli import Client


def confirm_separate(host, thread, token, text):
    """Internal adapter only. No descriptor, command-line or HTTP equivalent.

    host must supply the private, authenticated Core confirmation, retained
    observation and a one-invocation collector channel. The channel checks the
    live claim again at use. No retry on any exception, including lost reply.
    """
    import hashlib
    import re
    import time

    def digest(value):
        return isinstance(value, str) and re.fullmatch('[a-f0-9]{64}', value)

    review = host.review_for(thread, token)
    snapshot = review['snapshot']
    issued, expires = review['issued'], review['expires']
    if (not digest(thread) or not digest(review['binding']) or snapshot['thread'] != thread
            or type(snapshot['guard']) is not int or snapshot['guard'] != 3
            or type(issued) is not int or type(expires) is not int
            or not isinstance(text, str) or not text.strip() or len(text.encode()) > 12000
            or hashlib.sha256(text.encode()).hexdigest() != snapshot['candidate_hash']
            or not issued <= time.time_ns() // 1_000_000 < expires <= issued + 120000):
        raise ValueError('Review changed')
    mode, key = host.confirm_new_only(thread, token, text)
    if not digest(key) or key == snapshot['active']['transaction']:
        raise ValueError('Invalid transaction')
    if mode == 'status_only':
        return mode, key
    if mode != 'claimed':
        raise ValueError('Unconfirmed')
    # Never feed this transaction to ordinary send, even if the collector
    # is missing, refused preparation, or the one-shot invocation timed out.
    host.dispatch_separate(
        dict(version=1, accountKey=snapshot['account'], conversationId=snapshot['conversation'],
             text=text, transactionId=key),
        dict(operation=mode, token=token, issued=issued, expires=expires,
             transaction=key, binding=review['binding']))
    return 'status_only', key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--descriptor', required=True)
    args = parser.parse_args()
    client = Client(args.descriptor)
    raw = sys.stdin.buffer.read(29 * 1024 * 1024 + 1)
    if len(raw) > 29 * 1024 * 1024:
        raise ValueError('Saved send request too large')
    body = json.loads(raw)
    request = urllib.request.Request(client.endpoint.rstrip('/') + '/v1/saved/send', data=json.dumps(body).encode(),
                                    headers={'Authorization': 'Bearer ' + client.token, 'Content-Type': 'application/json'})
    try:
        with client.opener.open(request, timeout=260) as response:
            result = json.loads(response.read(8192))
    except urllib.error.HTTPError as error:
        try:
            data = json.loads(error.read(8192))
            code = data.get('error', '')
        except Exception:
            code = ''
        allowed = {'saved_send_uncertain', 'saved_send_busy', 'saved_send_source_busy', 'saved_send_source_changed',
                   'saved_send_disabled', 'saved_send_account_mismatch', 'saved_send_transaction_conflict',
                   'saved_send_composer_unavailable', 'saved_send_draft_mismatch', 'saved_send_wrong_page',
                   'saved_send_existing_draft', 'saved_send_challenge', 'saved_send_login_required',
                   'saved_send_invalid_attachment', 'saved_send_attachment_upload_failed'}
        result = {'version': 1, 'status': 'uncertain' if code not in allowed or code == 'saved_send_uncertain' else 'not_sent',
                  'error': code if code in allowed else 'saved_send_failed'}
    except (urllib.error.URLError, TimeoutError):
        result = {'version': 1, 'status': 'uncertain', 'error': 'saved_send_transport_lost'}
    print(json.dumps(result))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print(json.dumps({'version': 1, 'status': 'uncertain', 'error': 'saved_send_client_failed'}))
        sys.exit(1)
