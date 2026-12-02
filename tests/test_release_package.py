"""Regression for the missing-main.py download: test the extracted release."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


class ReleasePackageTests(unittest.TestCase):
    def test_delivered_archive_contains_launcher_and_runs_help(self):
        with tempfile.TemporaryDirectory(prefix='group31-release-') as directory:
            folder = Path(directory)
            archive_path = folder / 'release.zip'
            subprocess.run([sys.executable, str(ROOT / 'tools/package_release.py'),
                            '--output', str(archive_path)], check=True, capture_output=True, text=True)
            with zipfile.ZipFile(archive_path) as archive:
                self.assertIn('group31-bioreactor/main.py', archive.namelist())
                self.assertNotIn('group31-bioreactor/.env', archive.namelist())
                manifest = json.loads(archive.read('group31-bioreactor/SOURCE_MANIFEST.json'))
                for entry in manifest['files']:
                    data = archive.read('group31-bioreactor/' + entry['path'])
                    self.assertEqual(hashlib.sha256(data).hexdigest(), entry['sha256'])
                archive.extractall(folder / 'unpacked')
            extracted = folder / 'unpacked/group31-bioreactor'
            env = dict(os.environ, PYTHONPATH='')
            result = subprocess.run([sys.executable, 'main.py', '--help'], cwd=extracted,
                                    env=env, check=True, capture_output=True, text=True)
            self.assertIn('--demo', result.stdout)
            self.assertIn('--live', result.stdout)


if __name__ == '__main__':
    unittest.main()
