# -*- coding: utf-8 -*-
"""
メールを1通送る（2026-11-30 TAKERU担当（T）。声の工房の「できました」の知らせ用）
  使い方：python send_mail.py --to <宛先> --subject <件名> --body <本文の txt（UTF-8）>
  送り手は editor/secrets.json の smtp（Gmail の SMTP。アプリパスワード）。secrets.json は git に上げない。
  結果は1行の JSON（{"ok": true} か {"ok": false, "error": ...}）。
"""
import argparse, json, os, smtplib, sys
from email.mime.text import MIMEText
from email.header import Header
from email.utils import formataddr

sys.stdout.reconfigure(encoding='utf-8')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--to', required=True)
    ap.add_argument('--subject', required=True)
    ap.add_argument('--body', required=True)
    a = ap.parse_args()
    here = os.path.dirname(os.path.abspath(__file__))
    s = json.load(open(os.path.join(here, '..', 'secrets.json'), encoding='utf-8'))['smtp']
    body = open(a.body, encoding='utf-8').read()
    msg = MIMEText(body, 'plain', 'utf-8')
    msg['Subject'] = Header(a.subject, 'utf-8')
    msg['From'] = formataddr((str(Header(s.get('from_name', ''), 'utf-8')), s.get('from_addr') or s['user']))
    msg['To'] = a.to
    with smtplib.SMTP(s['host'], int(s.get('port', 587)), timeout=60) as m:
        m.starttls()
        m.login(s['user'], s['pass'].replace(' ', ''))
        m.sendmail(s.get('from_addr') or s['user'], [a.to], msg.as_string())
    print(json.dumps({'ok': True}))


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print(json.dumps({'ok': False, 'error': f'{type(e).__name__}: {e}'}, ensure_ascii=False))
