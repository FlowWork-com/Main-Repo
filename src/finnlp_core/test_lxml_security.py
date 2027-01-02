from __future__ import annotations

from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from lxml import etree


class LxmlExternalEntityDefaultsTests(unittest.TestCase):
    """Guard lxml's default parser behavior for untrusted XML inputs."""

    def _parse_with_iterparse(self, payload: bytes):
        root = None
        for _, element in etree.iterparse(BytesIO(payload), events=("end",)):
            if element.tag == "root":
                root = element
        if root is None:
            raise AssertionError("root element was not parsed")
        return root

    def _assert_external_files_are_not_expanded(self, parser):
        marker = "FLOWWORK_EXTERNAL_ENTITY_MUST_NOT_BE_READ"
        with TemporaryDirectory() as directory:
            root = Path(directory)
            secret_file = root / "secret.txt"
            secret_file.write_text(marker, encoding="utf-8")
            external_dtd = root / "external.dtd"
            external_dtd.write_text(
                '<!ENTITY injected "' + marker + '">',
                encoding="utf-8",
            )

            general_entity = (
                '<!DOCTYPE root [<!ENTITY local SYSTEM "'
                + secret_file.as_uri()
                + '">]><root>&local;</root>'
            ).encode("utf-8")
            parameter_entity = (
                '<!DOCTYPE root [<!ENTITY % ext SYSTEM "'
                + external_dtd.as_uri()
                + '">%ext;]><root>&injected;</root>'
            ).encode("utf-8")

            for payload in (general_entity, parameter_entity):
                try:
                    parsed = parser(payload)
                except etree.XMLSyntaxError:
                    # Rejecting an unresolved external entity is also safe.
                    continue
                rendered = "".join(parsed.itertext())
                self.assertNotIn(marker, rendered)

    def test_iterparse_default_does_not_read_external_entities(self):
        self._assert_external_files_are_not_expanded(self._parse_with_iterparse)

    def test_etcompat_xml_parser_default_does_not_read_external_entities(self):
        self._assert_external_files_are_not_expanded(
            lambda payload: etree.fromstring(payload, parser=etree.ETCompatXMLParser())
        )


if __name__ == "__main__":
    unittest.main()
