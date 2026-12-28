#!/usr/bin/env python3
"""Read observed saved-send progress. No prompt or credential is printed."""
import argparse
import json
import sys
import urllib.request
from cli import Client


def reviewed_revision(raw):
    """Private revisionFor callback. Never trust a revision supplied by the client."""
    from archive import normalize

    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError('Ambiguous history object')
        return result

    def invalid(_):
        raise ValueError('Invalid history number')

    if not isinstance(raw, str) or len(raw.encode()) > 32 * 1024 * 1024:
        raise ValueError('Invalid history')
    data = json.loads(raw, object_pairs_hook=unique, parse_constant=invalid)
    normalized, _, revision = normalize(data)
    if normalized['incomplete'] or normalized['is_archived']:
        raise ValueError('Incomplete history')
    return revision


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--descriptor', required=True)
    args = parser.parse_args()
    try:
        client = Client(args.descriptor)
        body = json.loads(sys.stdin.buffer.read(2048))
        req = urllib.request.Request(client.endpoint.rstrip('/') + '/v1/saved/status', data=json.dumps(body).encode(),
            headers={'Authorization': 'Bearer ' + client.token, 'Content-Type': 'application/json'})
        with client.opener.open(req, timeout=60 if body.get('action') == 'verify_prior' else 10) as response:
            print(response.read(2048).decode())
    except Exception:
        print('{"version":1,"phase":"unavailable"}')
        sys.exit(1)
