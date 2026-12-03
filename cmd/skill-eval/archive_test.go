package main

import (
	"archive/zip"
	"os"
	"path/filepath"
	"testing"
)

func writeZip(t *testing.T, name string, entries map[string]string) string {
	t.Helper()
	filename := filepath.Join(t.TempDir(), "fixture.zip")
	file, err := os.Create(filename)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	for entry, contents := range entries {
		item, err := writer.Create(entry)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := item.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	return filename
}

func TestValidateArchiveAllowsSafeArchiveWithoutExtracting(t *testing.T) {
	filename := writeZip(t, "safe", map[string]string{"skill/SKILL.md": "---\nname: safe\n---\n"})
	if err := validateArchive(filename); err != nil {
		t.Fatalf("validateArchive returned %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(filename), "skill")); !os.IsNotExist(err) {
		t.Fatalf("archive unexpectedly extracted: stat error = %v", err)
	}
}

func TestValidateArchiveRejectsTraversalAndAbsoluteNames(t *testing.T) {
	for _, name := range []string{"../outside", "/absolute", "C:/outside", `dir\..\outside`} {
		t.Run(name, func(t *testing.T) {
			filename := writeZip(t, name, map[string]string{name: "x"})
			if err := validateArchive(filename); err == nil {
				t.Fatal("expected unsafe archive path to fail validation")
			}
		})
	}
}

func TestValidateArchiveRejectsSymbolicLinks(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "symlink.zip")
	file, err := os.Create(filename)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	header := &zip.FileHeader{Name: "link"}
	header.SetMode(os.ModeSymlink | 0o777)
	item, err := writer.CreateHeader(header)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = item.Write([]byte("../../outside"))
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if err := validateArchive(filename); err == nil {
		t.Fatal("expected symlink entry to fail validation")
	}
}
