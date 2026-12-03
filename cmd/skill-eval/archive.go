package main

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
)

const (
	maxArchiveBytes      = 100 << 20
	maxArchiveEntryBytes = 20 << 20
	maxArchiveEntries    = 10000
)

func validateArchive(filename string) error {
	sourceInfo, err := os.Lstat(filename)
	if err != nil {
		return fmt.Errorf("stat archive: %w", err)
	}
	if sourceInfo.Mode()&os.ModeSymlink != 0 || !sourceInfo.Mode().IsRegular() {
		return fmt.Errorf("archive must be a regular, non-symlink file")
	}
	file, err := os.Open(filename)
	if err != nil {
		return fmt.Errorf("open archive: %w", err)
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("stat archive: %w", err)
	}
	if info.Size() > maxArchiveBytes {
		return fmt.Errorf("archive exceeds %d byte limit", maxArchiveBytes)
	}
	reader, err := zip.NewReader(file, info.Size())
	if err != nil {
		return fmt.Errorf("invalid zip archive: %w", err)
	}
	if len(reader.File) > maxArchiveEntries {
		return fmt.Errorf("archive exceeds %d entry limit", maxArchiveEntries)
	}

	var total uint64
	for _, entry := range reader.File {
		if err := validateArchiveEntryName(entry.Name); err != nil {
			return err
		}
		if entry.Mode()&os.ModeSymlink != 0 || (!entry.FileInfo().IsDir() && !entry.Mode().IsRegular()) {
			return fmt.Errorf("archive entry %q has an unsafe file type", entry.Name)
		}
		if entry.UncompressedSize64 > maxArchiveEntryBytes {
			return fmt.Errorf("archive entry %q exceeds %d byte uncompressed limit", entry.Name, maxArchiveEntryBytes)
		}
		total += entry.UncompressedSize64
		if total > maxArchiveBytes {
			return fmt.Errorf("archive exceeds %d byte total uncompressed limit", maxArchiveBytes)
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		stream, err := entry.Open()
		if err != nil {
			return fmt.Errorf("read archive entry %q: %w", entry.Name, err)
		}
		n, readErr := io.Copy(io.Discard, io.LimitReader(stream, maxArchiveEntryBytes+1))
		closeErr := stream.Close()
		if readErr != nil {
			return fmt.Errorf("read archive entry %q: %w", entry.Name, readErr)
		}
		if closeErr != nil {
			return fmt.Errorf("close archive entry %q: %w", entry.Name, closeErr)
		}
		if n > maxArchiveEntryBytes || uint64(n) != entry.UncompressedSize64 {
			return fmt.Errorf("archive entry %q has an invalid or excessive uncompressed size", entry.Name)
		}
	}
	return nil
}

func validateArchiveEntryName(name string) error {
	if name == "" || strings.ContainsRune(name, '\x00') || strings.Contains(name, "\\") || strings.HasPrefix(name, "/") {
		return fmt.Errorf("archive entry has an unsafe path %q", name)
	}
	for _, segment := range strings.Split(name, "/") {
		if segment == ".." {
			return fmt.Errorf("archive entry contains a parent path segment: %q", name)
		}
	}
	if len(name) >= 2 && ((name[0] >= 'A' && name[0] <= 'Z') || (name[0] >= 'a' && name[0] <= 'z')) && name[1] == ':' {
		return fmt.Errorf("archive entry has an absolute drive path %q", name)
	}
	clean := path.Clean(name)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return fmt.Errorf("archive entry escapes its extraction root: %q", name)
	}
	return nil
}
