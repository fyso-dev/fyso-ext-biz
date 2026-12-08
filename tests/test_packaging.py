"""Run the real Copier consumer against supported and unsupported hosts."""
import json
import os
from pathlib import Path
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
            self.assertTrue((project / 'extensions/biz/process.yaml').is_file())
            for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize', 'pages/workflows.yaml', 'pages/feedback.yaml'):
                self.assertFalse((project / 'extensions/biz' / name).exists(), name)
            self.assertFalse((project / 'project/workflows/ext-biz-people-sync.yaml').exists())
            self.assertTrue((project / 'project/workflows/ext-biz-dispatch.yaml').is_file())
            checkin = (project / 'project/workflows/ext-biz-checkin.yaml').read_text()
            self.assertIn('schedule: "0 9 * * 1-5"', checkin)
            self.assertIn('extensions/biz/checkin.cjs', checkin)
            self.assertIn('biz:checkin', tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())['tasks'])
            caddy = shutil.which('caddy')
            if caddy:
                fixture = project / 'Caddyfile'
                fixture.write_text('(fyso_login) {\n\theader X-Fixture enabled\n}\nimport extensions/biz/Caddyfile\n')
                adapted = subprocess.run([caddy, 'adapt', '--adapter', 'caddyfile', '--config', str(fixture)],
                    cwd=project, capture_output=True, text=True, timeout=30,
                    env={**os.environ, 'FYSO_WEB_DOMAIN': 'fixture.example', 'FYSO_HTTP_PORT': '6100',
                         'FYSO_EXT_BIZ_PORT': '6110'})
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
            (api.parent / 'access-api.json').write_text('{"version":1}\n')
            result = self.copy(project, *data)
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize', 'pages/workflows.yaml', 'pages/feedback.yaml'):
                self.assertTrue((project / 'extensions/biz' / name).is_file(), name)
            # The people of the Biz project are synced hourly, and on demand with a mise task.
            self.assertTrue((project / 'project/workflows/ext-biz-people-sync.yaml').is_file())
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertIn('biz:people-sync', config['tasks'])
            # Existing managed installs keep syncing their project: the people project defaults to it.
            self.assertEqual(config['env']['FYSO_BIZ_PEOPLE_PROJECT'], 'b9209a13-a003-48f9-abc7-65f98e25b856')

    def test_organization_alone_enables_managed_access_without_a_project(self):
        with tempfile.TemporaryDirectory(prefix='biz-org-') as temporary:
            project = Path(temporary)
            self.host(project)
            (project / 'framework/panel/access-api.json').write_text('{"version":1}\n')
            result = self.copy(project, '--data', 'biz_access_organization=fixture')
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ('authorize.caddy', 'bearer.caddy', 'native-sign-in.caddy', 'panel-access.caddy', 'mcp-authorize', 'pages/workflows.yaml', 'pages/feedback.yaml'):
                self.assertTrue((project / 'extensions/biz' / name).is_file(), name)
            config = tomllib.loads((project / '.config/mise/conf.d/ext-biz.toml').read_text())
            self.assertEqual(config['env']['FYSO_BIZ_ACCESS_ORGANIZATION'], 'fixture')
            self.assertEqual(config['env']['FYSO_BIZ_ACCESS_PROJECT'], '')
            # The web login signs people in with Fyso Business through the provider slot; the hook stores both values.
            provider = (project / 'extensions/biz/tinyauth.providers.yaml').read_text()
            self.assertIn('scopes: [framework_access]', provider)
            self.assertIn('clientId: "${FYSO_AUTH_BIZ_LOGIN_CLIENT_ID}"', provider)
            self.assertIn('clientSecret: "${FYSO_AUTH_BIZ_LOGIN_SECRET}"', provider)
            self.assertIn('authUrl: "https://fyso.biz/oauth/authorize?organization=fixture"', provider)
            # The project is optional; a project without an organization is still refused.
        with tempfile.TemporaryDirectory(prefix='biz-lone-') as temporary:
            lone = Path(temporary)
            self.host(lone)
            (lone / 'framework/panel/access-api.json').write_text('{"version":1}\n')
            refused = self.copy(lone, '--data', 'biz_access_project=b9209a13-a003-48f9-abc7-65f98e25b856')
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn('Set the organization too', refused.stderr)

    def test_panel_api_6_reaches_the_extension_through_the_framework_snippets(self):
        for version, forward, upstream in ((5, 'forward_auth unix//tmp/fyso-ext-biz-{$FYSO_HTTP_PORT}.sock {',
                                              'reverse_proxy unix//tmp/fyso-ext-biz-{$FYSO_HTTP_PORT}.sock'),
                                           (6, 'import fyso_ext_forward_auth biz /project-access/check {',
                                              'import fyso_ext_upstream biz')):
            with self.subTest(version=version), tempfile.TemporaryDirectory(prefix='biz-api-') as temporary:
                project = Path(temporary)
                self.host(project)
                (project / 'framework/panel/extension-api.json').write_text(f'{{"version":{version}}}\n')
                (project / 'framework/panel/access-api.json').write_text('{"version":1}\n')
                result = self.copy(project, '--data', 'biz_access_organization=fixture')
                self.assertEqual(result.returncode, 0, result.stderr)
                authorize = (project / 'extensions/biz/authorize.caddy').read_text()
                self.assertIn(forward, authorize)
                self.assertIn('header_up X-Fyso-Policy-Path {path}', authorize)
                self.assertIn('@bizStripProfileCookie', authorize)
                self.assertIn(upstream, (project / 'extensions/biz/panel-access.caddy').read_text())
                # D113: the bearer check and the native sign-in routes use the same two ways in.
                bearer = (project / 'extensions/biz/bearer.caddy').read_text()
                self.assertIn(forward.replace('/project-access/check', '/native/check') if version == 6 else forward, bearer)
                self.assertIn('/native/check', bearer)
                self.assertIn('copy_headers Remote-User Remote-Name Remote-Email Remote-Groups', bearer)
                native = (project / 'extensions/biz/native-sign-in.caddy').read_text()
                self.assertIn(upstream, native)
                for path in ('/.well-known/fyso-native-sign-in', '/extensions/biz/native/token', '/extensions/biz/native/logout'):
                    self.assertIn(path, native)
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
                (project / 'framework/panel/access-api.json').write_text('{"version":1}\n')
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
