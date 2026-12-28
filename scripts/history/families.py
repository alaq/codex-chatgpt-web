#!/usr/bin/env python3
"""Explicit, non-submitting inspection of one saved composer."""
import argparse
import json
import sys
import urllib.request
from cli import Client

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--descriptor', required=True)
    args = parser.parse_args()
    try:
        client = Client(args.descriptor)
        body = json.loads(sys.stdin.buffer.read(2048))
        request = urllib.request.Request(client.endpoint.rstrip('/') + '/v1/saved/families',
            data=json.dumps(body).encode(),
            headers={'Authorization': 'Bearer ' + client.token, 'Content-Type': 'application/json'})
        with client.opener.open(request, timeout=26) as response:
            print(response.read(32768).decode())
    except Exception:
        sys.exit(1)
