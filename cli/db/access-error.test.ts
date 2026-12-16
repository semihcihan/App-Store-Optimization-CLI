import fs from "node:fs";
import { dirname } from "node:path";
import { ASO_ENV } from "../shared/aso-env";
import { databaseAccessGuidance } from "./access-error";

describe("database permission guidance", () => {
  afterEach(() => jest.restoreAllMocks());

  it("requires evidence of denied access before suppressing a SQLite failure", () => {
    jest.spyOn(fs, "accessSync").mockImplementation(() => {});
    const error = Object.assign(new Error("readonly"), { code: "SQLITE_READONLY" });
    expect(databaseAccessGuidance(error)).toBeUndefined();
  });

  it("identifies a read-only parent directory without hiding unrelated errors", () => {
    const directory = dirname(ASO_ENV.dbPath);
    jest.spyOn(fs, "accessSync").mockImplementation((path) => {
      if (path === directory) throw Object.assign(new Error("denied"), { code: "EROFS" });
    });
    const failure = (code: string, path?: string) => Object.assign(new Error("failed"), { code, path });
    expect(databaseAccessGuidance(failure("SQLITE_CANTOPEN"))).toContain(ASO_ENV.dbPath);
    expect(databaseAccessGuidance(failure("EACCES", directory))).toContain("ASO_DB_PATH");
    expect(databaseAccessGuidance(failure("EROFS"))).toContain("ASO_DB_PATH");
    expect(databaseAccessGuidance(failure("EACCES", "unrelated"))).toBeUndefined();
    expect(databaseAccessGuidance(failure("SQLITE_BUSY"))).toBeUndefined();
  });
});
