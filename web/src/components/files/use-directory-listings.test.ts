import { describe, expect, test } from "bun:test";

import type { DirectoryListing } from "@/lib/files/listing";
import { HostControlError } from "@/lib/hostControl";
import { folderState } from "./use-directory-listings";

const listing: DirectoryListing = {
  path: "/home/me/src",
  homeDir: "/home/me",
  parent: "/home/me",
  entries: [{ name: "main.rs", path: "/home/me/src/main.rs", kind: "file", is_dir: false }],
  truncated: false,
  multiPage: false,
  head: "",
  changedOnHost: false,
};

describe("folderState", () => {
  test("a folder not answered yet is loading, not empty", () => {
    expect(folderState(undefined)).toEqual({ listing: undefined, loading: true, error: null });
    expect(folderState({ error: null, isFetching: false })).toEqual({
      listing: undefined,
      loading: true,
      error: null,
    });
  });

  test("a folder read again without an answer keeps its rows and says why", () => {
    const error = new HostControlError("timeout", "The host did not answer in time.");
    expect(folderState({ data: listing, error, isFetching: false })).toEqual({
      listing,
      loading: false,
      error,
    });
  });

  test("while it is asked again, rows on screen do not repeat the last failure", () => {
    const error = new HostControlError("timeout", "The host did not answer in time.");
    expect(folderState({ data: listing, error, isFetching: true })).toEqual({
      listing,
      loading: false,
      error: null,
    });
  });

  test("a folder the host says is gone shows why, not the rows it used to have", () => {
    for (const code of ["not_found", "permission_denied", "not_directory"]) {
      const error = new HostControlError(code);
      expect(folderState({ data: listing, error, isFetching: false })).toEqual({
        listing: undefined,
        loading: false,
        error,
      });
    }
  });

  test("a folder that never loaded keeps its failure while it is asked again", () => {
    const error = new HostControlError("timeout");
    expect(folderState({ error, isFetching: true })).toEqual({
      listing: undefined,
      loading: false,
      error,
    });
  });
});
