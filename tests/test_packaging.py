"""Run the real Copier consumer against supported and unsupported hosts."""
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[1]

class Packaging(unittest.TestCase):
    def copy(self, project, *options):
        return subprocess.run(['uvx', '--from', 'copier==9.19.1', 'copier', 'copy',
            '--trust', '--defaults', '--vcs-ref', 'HEAD', *options, str(ROOT), str(project)],
            capture_output=True, text=True, timeout=120)

    def setUp(self):
        if not shutil.which('uvx'):
            self.skipTest('uvx is required for the pinned Copier consumer')

    def test_installs_only_owned_slots_and_preserves_project_files(self):
        with tempfile.TemporaryDirectory(prefix='biz-install-') as temporary:
            project = Path(temporary)
            api = project / 'framework/panel/extension-api.json'
            api.parent.mkdir(parents=True)
            api.write_text('{"version":4}\n')
            (project / '.copier-answers.yml').write_text('port_base: 6100\n')
            (project / 'README.md').write_text('Project-owned documentation\n')
            result = self.copy(project)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((project / 'README.md').read_text(), 'Project-owned documentation\n')
            self.assertTrue((project / 'extensions/biz/panel/main.js').is_file())
            self.assertTrue((project / 'extensions/biz/pages/overview.yaml').is_file())
            self.assertTrue((project / 'extensions/biz/bot.cjs').is_file())
            page = (project / 'extensions/biz/pages/colaboracion.yaml').read_text()
            self.assertIn('visible: {api: colaboracion/estado, field: disponible}', page)
            self.assertIn('counter: {api: colaboracion/estado, field: pendientes, attention: true}', page)
            self.assertIn('beside: agent', page)
            for name in ('collaboration.cjs', 'collaboration-bot.cjs', 'collaboration-client.cjs', 'collaboration-listener.cjs', 'collaboration-notices.cjs', 'collaboration-panel.cjs', 'collaboration-prompts.cjs',
                         'collaboration-store.cjs', 'collaboration-threads.cjs', 'collaboration-tool.cjs', 'collaboration-worker.cjs',
                         'panel/colaboracion.html', 'panel/colaboracion.js', 'panel/colaboracion.css'):
                self.assertTrue((project / 'extensions/biz' / name).is_file(), name)
            self.assertTrue((project / 'extensions/biz/process.yaml').is_file())
            self.assertTrue((project / 'extensions/biz/dispatch-listener.cjs').is_file())
            self.assertIn('ext-biz-dispatch-listener:', (project / 'extensions/biz/process.yaml').read_text())
            for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize', 'pages/workflows.yaml', 'pages/feedback.yaml'):
                self.assertFalse((project / 'extensions/biz' / name).exists(), name)
            self.assertFalse((project / 'project/workflows/ext-biz-people-sync.yaml').exists())
            self.assertTrue((project / 'project/workflows/ext-biz-dispatch.yaml').is_file())
            checkin = (project / 'project/workflows/ext-biz-checkin.yaml').read_text()
            self.assertIn('schedule: "0 9 * * 1-5"', checkin)
            self.assertIn('extensions/biz/checkin.cjs', checkin)
            tasks = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())['tasks']
            self.assertIn('biz:checkin', tasks)
            self.assertNotIn('biz:context-sync', tasks)
            caddy = shutil.which('caddy')
            if caddy:
                fixture = project / 'Caddyfile'
                fixture.write_text('(fyso_login) {\n\theader X-Fixture enabled\n}\nimport extensions/biz/Caddyfile\n')
                # A mise shim can load the generated config before launching Caddy.
                adapted = subprocess.run([caddy, 'adapt', '--adapter', 'caddyfile', '--config', str(fixture)],
                    cwd=project, capture_output=True, text=True, timeout=30,
                    env={**os.environ, 'FYSO_WEB_DOMAIN': 'fixture.example', 'FYSO_HTTP_PORT': '6100',
                         'FYSO_EXT_BIZ_PORT': '6110', 'MISE_TRUSTED_CONFIG_PATHS': str(project.resolve())})
                self.assertEqual(adapted.returncode, 0, adapted.stderr)
                servers = json.loads(adapted.stdout)['apps']['http']['servers']
                hosts = {host for server in servers.values() for route in server['routes']
                         for matcher in route.get('match', []) for host in matcher.get('host', [])}
                self.assertIn('biz.fixture.example', hosts)
            self.assertFalse((project / 'extensions/biz/tinyauth.providers.yaml').exists())
            env = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())['env']
            self.assertEqual(env['FYSO_EXT_BIZ_PORT'], '6110')
            self.assertEqual(env['FYSO_BIZ_PEOPLE_PROJECT'], '')
            self.assertNotIn('FYSO_WEB_SCHEME', env)
            mcp = json.loads((project / 'extensions/biz/mcp.json').read_text())
            # Bots reach Biz through the local allow-list proxy; no credential in .mcp.json.
            self.assertEqual(mcp['mcpServers']['fyso-biz'], {'type': 'stdio', 'command': 'framework/scripts/run-ext.sh',
                             'args': ['biz', '--', 'node', 'extensions/biz/mcp-proxy.cjs']})
            self.assertTrue((project / 'extensions/biz/mcp-proxy.cjs').is_file())
            for name in ['tests', 'scripts', 'panel-src', 'docs', 'artifacts', '.data', 'mise.toml', 'package.json']:
                self.assertFalse((project / name).exists(), name)

    def test_installs_policy_slots_only_for_managed_access(self):
        data = ('--data', 'biz_access_organization=fixture', '--data',
                'biz_access_project=b9209a13-a003-48f9-abc7-65f98e25b856')
        with tempfile.TemporaryDirectory(prefix='biz-managed-') as temporary:
            project = Path(temporary)
            api = project / 'framework/panel/extension-api.json'
            api.parent.mkdir(parents=True)
            api.write_text('{"version":4}\n')
            (project / '.copier-answers.yml').write_text('port_base: 6100\n')
            denied = self.copy(project, *data)
            self.assertNotEqual(denied.returncode, 0)
            self.assertIn('Update the framework', denied.stderr)
            self.assertFalse((project / 'extensions').exists())
            # Access API 1 to 3 have no authority mode (D115): Biz-managed access needs version 4.
            (api.parent / 'access-api.json').write_text('{"version":3}\n')
            old = self.copy(project, *data)
            self.assertNotEqual(old.returncode, 0)
            self.assertIn('Update the framework', old.stderr)
            self.assertFalse((project / 'extensions').exists())
            (api.parent / 'access-api.json').write_text('{"version":4}\n')
            result = self.copy(project, *data)
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize',
                         'session.caddy', 'session-end.caddy', 'pages/workflows.yaml', 'pages/feedback.yaml'):
                self.assertTrue((project / 'extensions/biz' / name).is_file(), name)
            # The people of the Biz project are synced hourly, and on demand with a mise task.
            self.assertTrue((project / 'project/workflows/ext-biz-people-sync.yaml').is_file())
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertIn('biz:people-sync', config['tasks'])
            # Existing managed installs keep syncing their project: the people project defaults to it.
            self.assertEqual(config['env']['FYSO_BIZ_PEOPLE_PROJECT'], 'b9209a13-a003-48f9-abc7-65f98e25b856')

    def test_the_mcp_relay_is_installed_only_when_asked_for(self):
        relay = ('--data', 'mcp_relay_service=https://mcp.example.com')
        for options, expected in (((), False), (relay, True)):
            with tempfile.TemporaryDirectory(prefix='biz-relay-') as temporary:
                project = Path(temporary)
                self.host(project)
                (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
                result = self.copy(project, '--data', 'biz_access_organization=fixture', *options)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((project / 'extensions/biz/mcp-relay').is_file(), expected)
                processes = (project / 'extensions/biz/process.yaml').read_text()
                self.assertEqual('ext-biz-mcp-relay:' in processes, expected)
                config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
                self.assertEqual(config['env'].get('FYSO_MCP_RELAY_SERVICE'), 'https://mcp.example.com' if expected else None)
                self.assertEqual('biz:relay:status' in config['tasks'], expected)
        with tempfile.TemporaryDirectory(prefix='biz-relay-alone-') as temporary:
            project = Path(temporary)
            self.host(project)
            refused = self.copy(project, *relay)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn('needs biz_access_organization', refused.stderr)

    def test_organization_alone_enables_managed_access_without_a_project(self):
        with tempfile.TemporaryDirectory(prefix='biz-org-') as temporary:
            project = Path(temporary)
            self.host(project)
            (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
            result = self.copy(project, '--data', 'biz_access_organization=fixture')
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize',
                         'session.caddy', 'session-end.caddy', 'pages/workflows.yaml', 'pages/feedback.yaml'):
                self.assertTrue((project / 'extensions/biz' / name).is_file(), name)
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertEqual(config['env']['FYSO_BIZ_ACCESS_ORGANIZATION'], 'fixture')
            self.assertEqual(config['env']['FYSO_BIZ_ACCESS_PROJECT'], '')
            # One authority per environment (D115): the extension's own session, never the web login. There is no
            # Tinyauth provider for Fyso Business, and the strip regex covers the managed session's cookie name.
            self.assertEqual(config['env']['FYSO_AUTH_MODE'], 'managed')
            self.assertFalse((project / 'extensions/biz/tinyauth.providers.yaml').exists())
            self.assertIn('(__Host-|__Secure-)?fyso_biz_profile(_state)?=', (project / 'extensions/biz/authorize.caddy').read_text())
            # The project is optional; a project without an organization is still refused.
        with tempfile.TemporaryDirectory(prefix='biz-lone-') as temporary:
            lone = Path(temporary)
            self.host(lone)
            (lone / 'framework/panel/access-api.json').write_text('{"version":4}\n')
            refused = self.copy(lone, '--data', 'biz_access_project=b9209a13-a003-48f9-abc7-65f98e25b856')
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn('Set the organization too', refused.stderr)

    def test_the_managed_authority_is_on_only_for_biz_managed_access_without_publication(self):
        files = ('session.caddy', 'session-end.caddy')
        # No organization: local mode, nothing of the managed session.
        with tempfile.TemporaryDirectory(prefix='biz-local-') as temporary:
            project = Path(temporary)
            self.host(project)
            result = self.copy(project)
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in files:
                self.assertFalse((project / 'extensions/biz' / name).exists(), name)
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertNotIn('FYSO_AUTH_MODE', config['env'])
        # Panel publication keeps Tinyauth and its own provider, even with an organization.
        with tempfile.TemporaryDirectory(prefix='biz-publication-mode-') as temporary:
            project = Path(temporary)
            self.host(project)
            (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
            result = self.copy(project, '-d', 'biz_access_organization=fixture', '-d', 'panel_publication=true',
                '-d', 'publication_service=https://publish.example.com',
                '-d', 'biz_sso_client_id=fixture', '-d', 'biz_sso_email=fixture@example.com')
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in files:
                self.assertFalse((project / 'extensions/biz' / name).exists(), name)
            self.assertTrue((project / 'extensions/biz/tinyauth.providers.yaml').is_file())
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertNotIn('FYSO_AUTH_MODE', config['env'])

    def test_panel_api_6_reaches_the_extension_through_the_framework_snippets(self):
        for version, forward, upstream in ((5, 'forward_auth unix//tmp/fyso-ext-biz-{$FYSO_HTTP_PORT}.sock {',
                                              'reverse_proxy unix//tmp/fyso-ext-biz-{$FYSO_HTTP_PORT}.sock'),
                                           (6, 'import fyso_ext_forward_auth biz /project-access/check {',
                                              'import fyso_ext_upstream biz')):
            with self.subTest(version=version), tempfile.TemporaryDirectory(prefix='biz-api-') as temporary:
                project = Path(temporary)
                self.host(project)
                (project / 'framework/panel/extension-api.json').write_text(f'{{"version":{version}}}\n')
                (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
                result = self.copy(project, '--data', 'biz_access_organization=fixture')
                self.assertEqual(result.returncode, 0, result.stderr)
                authorize = (project / 'extensions/biz/authorize.caddy').read_text()
                self.assertIn(forward, authorize)
                self.assertIn('header_up X-Fyso-Policy-Path {path}', authorize)
                self.assertIn('@bizStripProfileCookie', authorize)
                # The strip exceptions are the panel host's only (the managed session cookie is domain-wide).
                self.assertRegex(authorize, r'@bizStripProfileCookie \{\s+not \{\s+host panel\.\{\$FYSO_WEB_DOMAIN\}\s+path /api/panel-access ')
                self.assertIn(upstream, (project / 'extensions/biz/panel-access.caddy').read_text())
                # D113 bearer/native sign-in and D115 managed browser sessions share this extension.
                bearer = (project / 'extensions/biz/bearer.caddy').read_text()
                self.assertIn(forward.replace('/project-access/check', '/native/check') if version == 6 else forward, bearer)
                self.assertIn('/native/check', bearer)
                self.assertIn('copy_headers Remote-User Remote-Name Remote-Email Remote-Groups', bearer)
                native = (project / 'extensions/biz/native-sign-in.caddy').read_text()
                self.assertIn(upstream, native)
                for path in ('/.well-known/fyso-native-sign-in', '/extensions/biz/native/token', '/extensions/biz/native/logout'):
                    self.assertIn(path, native)
                session = (project / 'extensions/biz/session.caddy').read_text()
                self.assertIn('import fyso_ext_forward_auth biz /session/check {' if version == 6 else forward, session)
                self.assertIn('/session/check', session)
                self.assertIn('copy_headers Remote-User Remote-Name Remote-Email Remote-Groups X-Fyso-Session-Public', session)
                end = (project / 'extensions/biz/session-end.caddy').read_text()
                self.assertIn('rewrite * /profile/logout', end)
                self.assertIn(upstream, end)
                # One readiness check for every system: Node, not curl in a shell.
                self.assertIn('framework/scripts/run-ext.sh biz -- node extensions/biz/ready.cjs',
                              (project / 'extensions/biz/process.yaml').read_text())

    def host(self, project):
        api = project / 'framework/panel/extension-api.json'
        api.parent.mkdir(parents=True)
        api.write_text('{"version":4}\n')
        (project / '.copier-answers.yml').write_text('port_base: 6100\n')

    def assert_people_only(self, project):
        for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize', 'pages/workflows.yaml', 'pages/feedback.yaml'):
            self.assertFalse((project / 'extensions/biz' / name).exists(), name)
        self.assertTrue((project / 'project/workflows/ext-biz-people-sync.yaml').is_file())
        config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
        self.assertIn('biz:people-sync', config['tasks'])
        self.assertEqual(config['env']['FYSO_BIZ_PEOPLE_PROJECT'], 'b9209a13-a003-48f9-abc7-65f98e25b856')
        self.assertEqual(config['env']['FYSO_BIZ_ACCESS_PROJECT'], '')
        self.assertEqual(config['env']['FYSO_BIZ_ACCESS_ORGANIZATION'], '')

    def test_people_project_alone_syncs_people_without_gating_the_panel(self):
        with tempfile.TemporaryDirectory(prefix='biz-people-') as temporary:
            project = Path(temporary)
            self.host(project)
            invalid = self.copy(project, '--data', 'biz_people_project=not-a-uuid')
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn('Enter the project UUID', invalid.stderr)
            self.assertFalse((project / 'extensions').exists())
            # No framework access API: the people project needs only the Biz connection.
            result = self.copy(project, '--data', 'biz_people_project=b9209a13-a003-48f9-abc7-65f98e25b856')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assert_people_only(project)

    def test_people_project_survives_a_native_update_without_the_access_api(self):
        # `copier update` renders the old version in a temporary directory without the
        # project's framework/panel/*.json; the people project must not depend on them.
        with tempfile.TemporaryDirectory(prefix='biz-people-update-') as temporary:
            base = Path(temporary)
            source = base / 'source'
            shutil.copytree(ROOT, source, ignore=shutil.ignore_patterns('.git', '.data', '__pycache__', 'node_modules'))
            project = base / 'project'
            self.host(project)
            def run(args, cwd):
                result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=120)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            def commit(directory):
                run(['git', 'add', '.'], directory)
                run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], directory)
            run(['git', 'init', '-q'], source)
            commit(source)
            run(['git', 'tag', 'v0.1.0'], source)
            copier = ['uvx', '--from', 'copier==9.19.1', 'copier']
            run(copier + ['copy', '--trust', '--defaults', '--vcs-ref', 'v0.1.0',
                '--data', 'biz_people_project=b9209a13-a003-48f9-abc7-65f98e25b856', str(source), str(project)], base)
            run(['git', 'init', '-q'], project)
            commit(project)
            entry = source / 'extensions/biz/panel/index.html'
            entry.write_text(entry.read_text() + '<!-- release fixture -->\n')
            commit(source)
            run(['git', 'tag', 'v0.1.1'], source)
            run(copier + ['update', '--trust', '--defaults', '--answers-file', '.copier-answers.ext-biz.yml', '--vcs-ref', 'v0.1.1'], project)
            self.assertIn('release fixture', (project / 'extensions/biz/panel/index.html').read_text())
            self.assert_people_only(project)

    def test_managed_access_survives_a_native_update_without_the_framework_apis(self):
        # The old version is replayed in a temporary directory without framework/panel/*.json.
        for extra in ([], ['-d', 'biz_access_organization=other-org']):
            with tempfile.TemporaryDirectory(prefix='biz-access-update-') as temporary:
                base = Path(temporary)
                source = base / 'source'
                shutil.copytree(ROOT, source, ignore=shutil.ignore_patterns('.git', '.data', '__pycache__', 'node_modules'))
                project = base / 'project'
                self.host(project)
                (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
                def run(args, cwd):
                    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=120)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                def commit(directory):
                    run(['git', 'add', '.'], directory)
                    run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], directory)
                run(['git', 'init', '-q'], source)
                commit(source)
                run(['git', 'tag', 'v0.1.0'], source)
                copier = ['uvx', '--from', 'copier==9.19.1', 'copier']
                run(copier + ['copy', '--trust', '--defaults', '--vcs-ref', 'v0.1.0',
                    '--data', 'biz_access_organization=fixture', str(source), str(project)], base)
                run(['git', 'init', '-q'], project)
                commit(project)
                entry = source / 'extensions/biz/panel/index.html'
                entry.write_text(entry.read_text() + '<!-- release fixture -->\n')
                commit(source)
                run(['git', 'tag', 'v0.1.1'], source)
                run(copier + ['update', '--trust', '--defaults', '--answers-file', '.copier-answers.ext-biz.yml', '--vcs-ref', 'v0.1.1', *extra], project)
                self.assertIn('release fixture', (project / 'extensions/biz/panel/index.html').read_text())

    def gitleaks(self, directory):
        """The framework's publish scan (`gitleaks dir --no-banner --redact`) with the pinned gitleaks."""
        if not shutil.which('mise'):
            self.skipTest('mise is required for the pinned gitleaks')
        command = ['mise', 'exec', '--', 'gitleaks']
        version = subprocess.run(command + ['version'], cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(version.stdout.strip(), '8.30.1', version.stderr)
        with tempfile.TemporaryDirectory(prefix='biz-gitleaks-') as temporary:
            report = Path(temporary) / 'report.json'
            result = subprocess.run(command + ['dir', '--no-banner', '--redact', '--report-format', 'json',
                '--report-path', str(report), str(directory)], cwd=ROOT, capture_output=True, text=True, timeout=120)
            self.assertIn(result.returncode, (0, 1), result.stderr)
            findings = json.loads(report.read_text())
        return result.returncode, [(str(Path(f['File']).resolve().relative_to(directory.resolve())), f['StartLine'], f['RuleID'])
                                   for f in findings]

    def assert_public_organization(self, project, organization):
        answers = project / '.copier-answers.ext-biz.yml'
        parsed = subprocess.run(['uvx', '--from', 'copier==9.19.1', 'python', '-I', '-c',
            'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))', str(answers)],
            capture_output=True, text=True, timeout=120)
        self.assertEqual(parsed.returncode, 0, parsed.stderr)
        self.assertEqual(json.loads(parsed.stdout)['biz_access_organization'], organization)
        env = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())['env']
        self.assertEqual(env['FYSO_BIZ_ACCESS_ORGANIZATION'], organization)
        self.assertEqual(env['FYSO_DIST_BIZ_ORGANIZATION'], organization)

    # A valid slug that gitleaks' generic-api-key rule flags next to an `access` key without the inline allow.
    PUBLIC_ORGANIZATION = 'northwind-traders-x7q2'
    ORGANIZATION_FILES = ('.copier-answers.ext-biz.yml', '.config/mise/conf.d/ext-biz.toml')

    def test_the_public_organization_passes_the_publish_secret_scan(self):
        with tempfile.TemporaryDirectory(prefix='biz-org-scan-') as temporary:
            project = Path(temporary)
            self.host(project)
            (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
            result = self.copy(project, '--data', f'biz_access_organization={self.PUBLIC_ORGANIZATION}')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assert_public_organization(project, self.PUBLIC_ORGANIZATION)
            self.assertEqual(self.gitleaks(project), (0, []))
            # The default rules still scan both files: a credential on another line is reported in its file.
            for name, line in zip(self.ORGANIZATION_FILES,
                                  ('fixture_api_token: {}\n', 'FIXTURE_API_TOKEN = "{}"\n')):
                with self.subTest(file=name):
                    path = project / name
                    original = path.read_text()
                    try:
                        path.write_text(original + line.format(secrets.token_urlsafe(30)))
                        status, findings = self.gitleaks(project)
                        self.assertEqual(status, 1)
                        self.assertEqual(findings, [(name, original.count('\n') + 1, 'generic-api-key')])
                    finally:
                        path.write_text(original)

    def test_a_native_update_keeps_the_organization_and_clears_the_scan(self):
        with tempfile.TemporaryDirectory(prefix='biz-org-update-') as temporary:
            base = Path(temporary)
            source = base / 'source'
            shutil.copytree(ROOT, source, ignore=shutil.ignore_patterns('.git', '.data', '__pycache__', 'node_modules'))
            # The previous release: both files without the organization allow.
            (source / '.copier-answers.ext-biz.yml.slotjinja').write_text('{{ _copier_answers | to_nice_yaml -}}\n')
            config = source / '.config/mise/conf.d/ext-biz.toml.slotjinja'
            fixed = config.read_text()
            previous = re.sub(r'\{#[^\n]*-#\}\n', '', fixed).replace('{% if biz_access_organization %} # gitleaks:allow{% endif %}', '')
            self.assertNotIn('gitleaks:allow', previous)
            config.write_text(previous)
            project = base / 'project'
            self.host(project)
            (project / 'framework/panel/access-api.json').write_text('{"version":4}\n')
            def run(args, cwd):
                result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=120)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            def commit(directory):
                run(['git', 'add', '.'], directory)
                run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], directory)
            run(['git', 'init', '-q'], source)
            commit(source)
            run(['git', 'tag', 'v0.1.0'], source)
            copier = ['uvx', '--from', 'copier==9.19.1', 'copier']
            run(copier + ['copy', '--trust', '--defaults', '--vcs-ref', 'v0.1.0',
                '--data', f'biz_access_organization={self.PUBLIC_ORGANIZATION}', str(source), str(project)], base)
            run(['git', 'init', '-q'], project)
            commit(project)
            status, findings = self.gitleaks(project)
            self.assertEqual(status, 1)
            self.assertEqual(sorted({(name, rule) for name, _, rule in findings}),
                             sorted((name, 'generic-api-key') for name in self.ORGANIZATION_FILES))
            shutil.copy2(ROOT / '.copier-answers.ext-biz.yml.slotjinja', source / '.copier-answers.ext-biz.yml.slotjinja')
            config.write_text(fixed)
            entry = source / 'extensions/biz/panel/index.html'
            entry.write_text(entry.read_text() + '<!-- release fixture -->\n')
            commit(source)
            run(['git', 'tag', 'v0.1.1'], source)
            run(copier + ['update', '--trust', '--defaults', '--answers-file', '.copier-answers.ext-biz.yml', '--vcs-ref', 'v0.1.1'], project)
            self.assertIn('release fixture', (project / 'extensions/biz/panel/index.html').read_text())
            self.assertIn('_commit: v0.1.1\n', (project / '.copier-answers.ext-biz.yml').read_text())
            self.assert_public_organization(project, self.PUBLIC_ORGANIZATION)
            self.assertEqual(self.gitleaks(project), (0, []))

    def test_panel_publication_uses_the_existing_biz_installation(self):
        with tempfile.TemporaryDirectory(prefix='biz-publish-') as temporary:
            project = Path(temporary)
            api = project / 'framework/panel/extension-api.json'
            api.parent.mkdir(parents=True)
            api.write_text('{"version":4}\n')
            (project / '.copier-answers.yml').write_text('port_base: 6100\n')
            result = self.copy(project, '-d', 'panel_publication=true',
                '-d', 'publication_service=https://publish.example.com',
                '-d', 'biz_sso_client_id=fixture', '-d', 'biz_sso_email=fixture@example.com')
            self.assertEqual(result.returncode, 0, result.stderr)
            answers = sorted(p.name for p in project.glob('.copier-answers.ext-*.yml'))
            self.assertEqual(answers, ['.copier-answers.ext-biz.yml'])
            self.assertTrue((project / 'extensions/biz/mcp.json').is_file())
            self.assertTrue((project / 'extensions/biz/tinyauth.providers.yaml').is_file())
            self.assertFalse((project / 'service').exists())
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertEqual(config['env']['FYSO_WEB_SCHEME'], 'https')
            self.assertIn('biz:status', config['tasks'])
            self.assertIn('biz:publication:status', config['tasks'])

    def test_refuses_an_unsupported_host_before_writing_slots(self):
        with tempfile.TemporaryDirectory(prefix='biz-old-host-') as temporary:
            project = Path(temporary)
            result = self.copy(project)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((project / 'extensions').exists())
            self.assertFalse((project / '.copier-answers.ext-biz.yml').exists())

    def test_refuses_an_incompatible_api_version(self):
        with tempfile.TemporaryDirectory(prefix='biz-future-host-') as temporary:
            project = Path(temporary)
            api = project / 'framework/panel/extension-api.json'
            api.parent.mkdir(parents=True)
            api.write_text('{"version":3}\n')
            (project / '.copier-answers.yml').write_text('port_base: 6100\n')
            result = self.copy(project)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((project / 'extensions').exists())

    def test_native_tagged_upgrade_preserves_the_host(self):
        with tempfile.TemporaryDirectory(prefix='biz-upgrade-') as temporary:
            base = Path(temporary)
            source = base / 'source'
            shutil.copytree(ROOT, source, ignore=shutil.ignore_patterns('.git', '.data', '__pycache__', 'node_modules'))
            project = base / 'project'
            api = project / 'framework/panel/extension-api.json'
            api.parent.mkdir(parents=True)
            api.write_text('{"version":4}\n')
            (project / '.copier-answers.yml').write_text('port_base: 6100\n')
            def run(args, cwd):
                result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=120)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            def commit(directory):
                run(['git', 'add', '.'], directory)
                run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], directory)
            run(['git', 'init', '-q'], source)
            commit(source)
            run(['git', 'tag', 'v0.1.0'], source)
            copier = ['uvx', '--from', 'copier==9.19.1', 'copier']
            run(copier + ['copy', '--trust', '--defaults', '--vcs-ref', 'v0.1.0', str(source), str(project)], base)
            run(['git', 'init', '-q'], project)
            commit(project)
            entry = source / 'extensions/biz/panel/index.html'
            updated = entry.read_text() + '<!-- release fixture -->\n'
            entry.write_text(updated)
            commit(source)
            run(['git', 'tag', 'v0.1.1'], source)
            run(copier + ['update', '--trust', '--defaults', '--answers-file', '.copier-answers.ext-biz.yml', '--vcs-ref', 'v0.1.1'], project)
            self.assertEqual((project / 'extensions/biz/panel/index.html').read_text(), updated)
            self.assertEqual(json.loads(api.read_text())["version"], 4)

if __name__ == '__main__':
    unittest.main()
