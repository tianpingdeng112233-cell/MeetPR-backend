"""Check the public leaf certificate served by each host on port 443."""

import math
import socket
import ssl
import sys
import time

HOSTS = ("app.meetpr.cn", "dl.meetpr.cn", "meetpr.cn", "www.meetpr.cn")
MIN_DAYS = 21
MAX_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 3


def certificate_expiry(not_after, now):
    days = math.floor((ssl.cert_time_to_seconds(not_after) - now) / 86400)
    return days, days >= MIN_DAYS


def fetch_not_after(host, context):
    with socket.create_connection((host, 443), timeout=15) as conn:
        with context.wrap_socket(conn, server_hostname=host) as tls:
            return tls.getpeercert()["notAfter"]


def check_host(host, context, fetch=fetch_not_after, sleep=time.sleep):
    try:
        for attempt in range(1, MAX_ATTEMPTS + 1):
            try:
                not_after = fetch(host, context)
                break
            except ssl.SSLCertVerificationError:
                raise
            except OSError:
                if attempt == MAX_ATTEMPTS:
                    raise
                sleep(RETRY_DELAY_SECONDS)
        days, ok = certificate_expiry(not_after, time.time())
        print(f"{host}: notAfter={not_after}, remaining_days={days}, {'PASS' if ok else 'FAIL'}")
        return ok
    except (OSError, ValueError, KeyError) as error:
        print(f"{host}: notAfter=unavailable, remaining_days=unavailable, FAIL: {error}")
        return False


if __name__ == "__main__":
    context = ssl.create_default_context()
    results = [check_host(host, context) for host in (sys.argv[1:] or HOSTS)]
    sys.exit(0 if all(results) else 1)
