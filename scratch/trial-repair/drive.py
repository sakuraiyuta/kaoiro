"""Type the repair steps of the trial guide into a terminal, line by line.

drive.py <A|B|W> <guide.md> <candidate assets> <output folder> [folder for W]
Every key is a made-up word. The commands come from the guide's own blocks.
"""
import json
import os
import pexpect
import re
import subprocess
import sys
import time

PART, GUIDE, ASSETS, OUT = sys.argv[1:5]
SECOND = sys.argv[5] if len(sys.argv) > 5 else ''
FIRST = '~/kaoiro-trial'
ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>]')
NAMES = {'claude-code': 'Claude Code', 'codex': 'Codex',
         'antigravity': 'Antigravity', 'grok': 'Grok', 'muse': 'Muse Code'}
KEYS = {name: f'made-up-word-for-{name}' for name in ('codex', 'grok', 'muse')}
UNUSED = {'en': 'kaoiro did not use or change this file',
          'ja': 'kaoiro は使わず、変えていません'}
DONE = {'en': 'Setup is complete', 'ja': 'setup が終わりました'}
PAGE = '#if-setup-cannot-check-what-is-saved'
STATE = '/var/lib/docker/volumes/kaoiro-trial_runner-state/_data/home'
WHERE = {'codex': '.codex/auth.json', 'muse': '.config/muse/auth.json',
         'grok': 'grok-api-key'}
WORDS = {
    'en': {'folder': r'Shared folder \[[^\]]*\]:', 'use': r'Use this folder\?',
           'notice': r'Do you accept and continue\?', 'engine': r'Use {}\?',
           'number': r'Enter a number', 'review': r'Continue with these',
           'key': r'API key:', 'save': r'Type y and press Enter to save this',
           'keep': r'Keep using the saved key\?',
           'replace': r'Replace it with a new key\?'},
    'ja': {'folder': r'共有フォルダ \[[^\]]*\]:', 'use': r'このフォルダを使いますか',
           'notice': r'同意して進みますか', 'engine': r'{} を使いますか',
           'number': r'番号を入力してください \[1\]', 'review': r'この内容で進みますか',
           'key': r'API キー:', 'save': r'保存するには y を入力して',
           'keep': r'保存したキーを使い続けますか',
           'replace': r'新しいキーに置き換えますか'},
}

os.makedirs(OUT, exist_ok=True)
results = []


def blocks():
    text = open(GUIDE, encoding='utf-8').read()
    start = text.index('\n## If setup cannot check what is saved')
    part = text[start:text.index('\n## ', start + 5)]
    found = [[line.strip() for line in block.strip().split('\n')]
             for block in re.findall(r'(?s)```sh\n(.*?)```', part)]
    assert [len(block) for block in found] == [3, 3, 1], found
    again = re.search(r'3\. Run `([^`]+)` and choose the engine again', part)
    return (*found, again[1])


PREPARE, LOOK, SIGN_OUT, AGAIN = blocks()
FILE = LOOK[0].partition('=')[2]


def clean(text):
    text = re.sub(r'(launch_ticket=)[A-Za-z0-9_-]+', r'\1<hidden>', text)
    return ANSI.sub('', text).replace('\r', '')


def check(name, ok, more=''):
    results.append((name, bool(ok), more))
    print(('ok    ' if ok else 'FAIL  ') + name + (f'  [{more}]' if more else ''),
          flush=True)


def note(text):
    print('      ' + text, flush=True)


def shell(command):
    done = subprocess.run(command, shell=True, capture_output=True, text=True,
                          stdin=subprocess.DEVNULL)
    return done.returncode, (done.stdout + done.stderr).strip()


def inside(command):
    """Prepare or look at the saved files. Not a step of the guide."""
    return subprocess.run(
        ['sudo', 'sh', '-c', f'cd {STATE} && {command}'], text=True,
        stdin=subprocess.DEVNULL, capture_output=True).stdout.strip()


class Terminal:
    count = 0

    def __init__(self, case, folder=FIRST, lang=''):
        Terminal.count += 1
        self.path = f'{OUT}/{Terminal.count:02}-{case}.txt'
        self.case, self.lang, self.log = case, lang or 'en', []
        env = {**os.environ, 'TERM': 'xterm-256color'}
        for name in [n for n in env if n.startswith('KAOIRO_')]:
            del env[name]
        if lang:
            env['KAOIRO_LANG'] = lang
        self.c = pexpect.spawn('bash', ['-li'], encoding='utf-8', timeout=240,
                               dimensions=(50, 200), env=env,
                               cwd=os.path.expanduser('~'))
        self.c.sendline("PROMPT_COMMAND=; PS1='REA''DY> '")
        self.c.expect('READY> ')
        # A second folder can have a space in its name.
        place = folder if folder.startswith('~') else f"'{folder}'"
        code, _ = self.run('cd ' + place)
        assert code == 0, folder

    def wait(self, patterns, timeout=-1):
        """Which pattern came, and the text up to its end. A program of Windows
        asks where the cursor is, and a real terminal answers by itself."""
        text = ''
        while True:
            index = self.c.expect([*patterns, r'\x1b\[6n'], timeout=timeout)
            text += self.c.before + self.c.after
            if index < len(patterns):
                return index, text
            self.c.send('\x1b[1;1R')

    def end(self, line, out):
        self.c.sendline('echo "exit=$?"')
        self.c.expect(r'exit=(\d+)')
        code = int(self.c.match[1])
        self.c.expect('READY> ')
        out = clean(out)
        self.log.append(f'$ {line}\n{out.rstrip()}\n(exit {code})\n')
        with open(self.path, 'w', encoding='utf-8') as file:
            file.write('\n'.join(self.log))
        return code, out

    def run(self, line, question='', answer=''):
        """Type a line, and `answer` as often as `question` comes."""
        self.c.sendline(line)
        self.c.expect('\n')
        out, self.asked = '', 0
        while True:
            index, text = self.wait(
                ['READY> ', *([question] if question else [])])
            out += text
            if index == 0:
                return self.end(line, out.removesuffix('READY> '))
            self.asked += 1
            assert self.asked < 10, line
            self.c.sendline(answer)

    def setup(self, choice, answers, line=AGAIN, timeout=240):
        """Answer setup. `choice` has the numbers for each chosen engine, and
        each of `answers` is used once, in this order. None is Ctrl-C."""
        words, left, numbers = WORDS[self.lang], list(answers), []
        self.c.sendline(line)
        self.c.expect('\n')
        out = ''
        while True:
            rules = [(words['folder'], ''), (words['use'], 'y'),
                     (words['notice'], 'y'), (words['review'], ''),
                     (words['number'], 'number')]
            rules += [(words['engine'].format(name), id)
                      for id, name in NAMES.items()]
            rules += [(words[name], ('left', answer))
                      for name, answer in left[:1]]
            rules += [('READY> ', 'end')]
            index, text = self.wait([rule for rule, _ in rules], timeout)
            out += text
            answer = rules[index][1]
            if answer == 'end':
                break
            if isinstance(answer, tuple):
                left.pop(0)
                time.sleep(1.5)
                if answer[1] is None:
                    self.c.sendintr()
                    continue
                answer = answer[1]
            elif answer in NAMES:
                numbers = list(choice.get(answer, []))
                answer = 'y' if answer in choice else ''
            elif answer == 'number':
                answer = numbers.pop(0) if numbers else ''
            time.sleep(0.2)
            self.c.sendline(answer)
        code, out = self.end(line, out)
        return code, out, not left


def enter(engine):
    return [('key', KEYS[engine]), ('save', 'y')]


CHOICE = {'codex': {'codex': ['2']}, 'grok': {'grok': ['2']},
          'muse': {'muse': ['2', '1']}}


def make(case, engine, form, lang='', folder=FIRST):
    """Stop the trial, save something unusable and let setup say so."""
    terminal = Terminal(case + '-before', folder, lang)
    code, _ = terminal.run(PREPARE[0])
    assert code == 0, 'stop'
    path = WHERE[engine]
    kept = 'kept-elsewhere'
    inside(f'rm -rf {path} {kept}; mkdir -p "$(dirname {path})"; '
           f'chown 1000:1000 "$(dirname {path})"')
    if form == 'link':
        inside(f'echo kept > {kept}; chmod 600 {kept}; '
               f'ln -s /state/home/{kept} {path}; '
               f'chown -h 1000:1000 {path} {kept}')
    elif form == 'folder':
        inside(f'mkdir -m 700 {path}; echo x > {path}/inner')
    else:
        inside(f"printf '{form}' > {path}; chmod 600 {path}; "
               f'chown 1000:1000 {path}')
    before = seen(path)
    # Muse Code fails only when setup saves the key.
    answers = {'grok': [('keep', '')], 'muse': enter('muse')}.get(engine, [])
    code, out, used = terminal.setup(CHOICE[engine], answers)
    unsafe = form in ('link', 'folder')
    check(f'{case}: setup stops', code == 78 and used, f'exit {code}')
    check(f'{case}: the line of step 2 is ' + ('there' if unsafe else 'absent'),
          (UNUSED[terminal.lang] in out) == unsafe
          and not any(UNUSED[l] in out for l in UNUSED if l != terminal.lang))
    if unsafe:
        check(f'{case}: the path on the screen', f'/state/home/{path}' in out)
    check(f'{case}: setup names the section', PAGE in out)
    check(f'{case}: setup left it as it was', seen(path) == before)
    return before


def seen(path):
    return inside(f"stat -c '%F %U:%G %a %s %i %Y %N' {path} && "
                  f'if [ -f {path} ]; then sha256sum < {path}; fi')


def kept():
    return inside("stat -c '%F %u:%g %a %s %i %Y' kept-elsewhere && "
                  'sha256sum < kept-elsewhere')


def prepare(case, folder=FIRST, lang='', windows=False):
    terminal = Terminal(case + '-steps', folder, lang)
    lines = list(PREPARE)
    if windows:
        lines[0] = 'cmd.exe /c kaoiro-trial-windows.cmd stop'
    codes = [terminal.run(line)[0] for line in lines]
    check(f'{case}: step 1', codes == [0, 0, 0], str(codes))
    _, out = terminal.run('env | grep ^KAOIRO_ | sort')
    place = os.path.expanduser(folder)
    text = open(f'{place}/kaoiro-trial', encoding='utf-8').read()
    images = re.findall(r"(?m)^(KAOIRO_[A-Z]+_IMAGE)='([^']+)'$", text)
    wanted = {**dict(images), 'KAOIRO_UID': '1000', 'KAOIRO_GID': '1000',
              'KAOIRO_WORKSPACE': place}
    if lang:
        wanted['KAOIRO_LANG'] = lang
    got = dict(line.split('=', 1) for line in out.split('\n') if '=' in line)
    check(f'{case}: the values of step 1', len(images) == 2 and got == wanted,
          '' if got == wanted else json.dumps(got, ensure_ascii=False))
    return terminal


def by_file(case, terminal, engine, asks, user0=False):
    """Step 2 for a file that setup did not use."""
    path = '/state/home/' + WHERE[engine]
    line = LOOK[0].replace(FILE, path)
    assert terminal.run(line)[0] == 0
    code, out = terminal.run(LOOK[1])
    question = r'rm: [^\r\n]*\? '
    if user0:
        denied = 'Permission denied' in out
        note('ls: ' + ' / '.join(l for l in out.split('\n') if 'ls: ' in l))
        check(f'{case}: ls is refused', code != 0 and denied, f'exit {code}')
        code, out = terminal.run(LOOK[2], question, 'y')
        note('rm: ' + ' / '.join(l for l in out.split('\n') if 'rm: ' in l))
        check(f'{case}: rm says Permission denied',
              code != 0 and 'Permission denied' in out, f'exit {code}')
        last = LOOK[2].replace('--no-deps', '--no-deps --user 0')
    else:
        note('ls: ' + out.strip().split('\n')[-1])
        check(f'{case}: ls shows it', code == 0 and path in out, f'exit {code}')
        before = seen(WHERE[engine])
        code, out = terminal.run(LOOK[2], question, 'n')
        check(f'{case}: rm asks, and n keeps it', code == 0
              and terminal.asked == 1 and seen(WHERE[engine]) == before, f'exit {code}')
        last = LOOK[2]
    code, out = terminal.run(last, question, 'y')
    note('rm: ' + ' / '.join(l for l in out.split('\n') if 'rm: ' in l))
    check(f'{case}: rm asks and removes it', code == 0
          and terminal.asked == asks and not seen(WHERE[engine]),
          f'exit {code}, asked {terminal.asked}')


def again(case, terminal, engine, answers=()):
    """Step 3."""
    code, out, used = terminal.setup(CHOICE[engine],
                                     [*answers, *enter(engine)])
    check(f'{case}: step 3 ends', code == 0 and used
          and DONE[terminal.lang] in out, f'exit {code}')
    check(f'{case}: no key on the screen', KEYS[engine] not in out)
    path = WHERE[engine]
    check(f'{case}: a private file is saved now', inside(
        f"stat -c '%F %u:%g %a %h' {path}") == 'regular file 1000:1000 600 1')
    _, state = shell('docker inspect --format "{{.State.Status}} {{range '
                     '.Mounts}}{{if eq .Type \\"bind\\"}}{{.Source}}{{end}}'
                     '{{end}}" kaoiro-trial-runner-1')
    folder = os.path.expanduser('~/kaoiro-workspace')
    check(f'{case}: the trial runs with the folder chosen in setup',
          state == f'running {folder}', state)


def controls(case, folder=FIRST):
    """Without the two lines of step 1, and without each of them."""
    first, second = PREPARE[1:]
    where = r'required variable (\w+) is missing a value'
    for name, lines in (('both', []), ('the first', [second]),
                        ('the second', [first])):
        terminal = Terminal(f'{case}-without', folder)
        for line in lines:
            assert terminal.run(line)[0] == 0
        assert terminal.run(LOOK[0])[0] == 0
        seen_names = []
        for line in [LOOK[1], LOOK[2], SIGN_OUT[0]] * 3:
            code, out = terminal.run(line)
            names = sorted(set(re.findall(where, out)))
            seen_names.append((code, *names, 'Container' in out))
        kinds = sorted(set(seen_names))
        note(f'without {name}: {len(seen_names)} runs, exit, the variables '
             f'named and whether a container was made: {kinds}')
        images = ['KAOIRO_RUNNER_IMAGE', 'KAOIRO_SERVER_IMAGE']
        others = ['KAOIRO_UID', 'KAOIRO_WORKSPACE']
        wanted = {'both': images + others,
                  'the first': images, 'the second': others}[name]
        check(f'{case}: without {name} it stops and names what is missing',
              kinds == [(1, *wanted, False)], str(kinds))


def link_case(case, **options):
    before = make(case, 'codex', 'link', options.get('lang', ''),
                  options.get('folder', FIRST))
    target = kept()
    if case == 'A1':
        controls(case)
        check('A1: the controls changed nothing',
              seen(WHERE['codex']) == before and kept() == target)
    terminal = prepare(case, **options)
    by_file(case, terminal, 'codex', 1)
    check(f'{case}: what the link led to is unchanged',
          target and kept() == target)
    again(case, terminal, 'codex')
    check(f'{case}: and still after step 3', kept() == target)


def sign_out(case, terminal, engine, ok):
    code, out = terminal.run(SIGN_OUT[0].replace('codex', engine))
    note(f'logout: exit {code}: ' + out.strip().split('\n')[-1])
    check(f'{case}: the sign-out ' + ('ends without an error' if ok else
          'answers malformed auth file'),
          code == 0 if ok else code != 0 and 'malformed auth file' in out,
          f'exit {code}')


def network(wanted, name='bridge'):
    """Whether a container reaches the internet. The npm registry is one of
    the places that setup itself uses."""
    image = shell("sed -n \"s/^KAOIRO_RUNNER_IMAGE='\\(.*\\)'$/\\1/p\" "
                  '~/kaoiro-trial/kaoiro-trial')[1]
    code, out = shell(
        f'docker run --rm --network {name} --entrypoint node {image} -e "fetch(\'https://'
        "registry.npmjs.org/-/ping',{signal:AbortSignal.timeout(15000)})"
        '.then(r=>console.log(r.status),e=>{console.log(e.cause?.code??e.name);'
        'process.exit(3)})"')
    check('a container ' + ('reaches' if wanted else 'cannot reach')
          + f' the internet from {name}', (code == 0) == wanted,
          f'exit {code} {out[-80:]}')


def main():
    note(shell('uname -r')[1])
    note(shell('. /etc/os-release; echo "$PRETTY_NAME"; bash --version | head -1')
         [1].replace('\n', ' / '))
    note('LANG=' + os.environ.get('LANG', ''))
    print('== Get and unpack', flush=True)
    terminal = Terminal('unpack', '~')
    terminal.run('mkdir -p ~/kaoiro-trial && cd ~/kaoiro-trial')
    shell(f"cp '{ASSETS}'/kaoiro-trial.tar.gz* ~/kaoiro-trial/")
    code, out = terminal.run('sha256sum -c kaoiro-trial.tar.gz.sha256 && '
                             'tar -xzf kaoiro-trial.tar.gz')
    check('unpack', code == 0 and out.strip().endswith('OK'))
    network(True)

    print('== First setup: get the engines, then stop at the first key',
          flush=True)
    terminal = Terminal('first')
    everything = {id: numbers for one in CHOICE.values()
                  for id, numbers in one.items() if PART == 'B' or id == 'codex'}
    code, _, used = terminal.setup(everything, [('key', None)], timeout=1200)
    check('the engines are there and setup stops', code == 130 and used,
          f'exit {code}')
    note(shell('docker ps -a --format "{{.Names}} {{.Status}}"')[1])
    network(True, 'kaoiro-trial_default')
    # From here no container reaches a company, so no made-up key leaves.
    rule = 'DOCKER-USER -i br+ ! -o br+ -j REJECT'
    for bridge in (rule, rule.replace('br+', 'docker0')):
        assert shell(f'sudo iptables -I {bridge}')[0] == 0
    network(False)
    network(False, 'kaoiro-trial_default')

    if PART == 'A':
        print('== A1: one of the two lines, a link', flush=True)
        link_case('A1')
        print('== A2: one of the two lines, Permission denied', flush=True)
        make('A2', 'codex', 'folder')
        terminal = prepare('A2')
        by_file('A2', terminal, 'codex', 3, user0=True)
        again('A2', terminal, 'codex')
    elif PART == 'B':
        print('== B1: neither line, Codex', flush=True)
        make('B1', 'codex', 'not json')
        terminal = prepare('B1')
        sign_out('B1', terminal, 'codex', True)
        again('B1', terminal, 'codex')
        print('== B2: neither line, Muse Code', flush=True)
        make('B2', 'muse', 'not json')
        terminal = prepare('B2')
        sign_out('B2', terminal, 'muse', False)
        by_file('B2', terminal, 'muse', 1)
        again('B2', terminal, 'muse')
        print('== B3: neither line, Grok', flush=True)
        make('B3', 'grok', 'one\\ntwo\\n')
        terminal = prepare('B3')
        before = seen(WHERE['grok'])
        sign_out('B3', terminal, 'grok', True)
        check('B3: the sign-out keeps the key, as the guide says',
              seen(WHERE['grok']) == before)
        again('B3', terminal, 'grok', [('keep', 'n'), ('replace', '')])
    else:
        print('== W1: the link again, in Japanese, from a second folder',
              flush=True)
        assert shell(f"mkdir -p '{SECOND}' && tar -xzf ~/kaoiro-trial/"
                     f"kaoiro-trial.tar.gz -C '{SECOND}'")[0] == 0
        link_case('W1', lang='ja', folder=SECOND,
                  windows=SECOND.startswith('/mnt/'))
        print('== W2: neither line, Codex, there', flush=True)
        make('W2', 'codex', 'not json', 'ja', SECOND)
        terminal = prepare('W2', SECOND, 'ja')
        sign_out('W2', terminal, 'codex', True)
        again('W2', terminal, 'codex')
    note(shell('docker ps -a --format "{{.Names}} {{.Status}}"')[1])


try:
    main()
except BaseException as error:
    text = clean(str(error))
    check('the driver itself', False,
          type(error).__name__ + ': ' + text[-1500:])
bad = [name for name, ok, _ in results if not ok]
print(f'SUMMARY checks={len(results)} failed={len(bad)}')
for name in bad:
    print('  FAILED: ' + name)
sys.exit(1 if bad else 0)
