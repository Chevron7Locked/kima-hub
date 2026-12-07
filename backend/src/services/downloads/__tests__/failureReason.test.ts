import { failureReason, UNEXPECTED_FAILURE } from "../failureReason";
import { ConfigurationError, IntegrationError, UserFacingError } from "../../../utils/errors";
import { AcquisitionError, AcquisitionErrorType } from "../../lidarr";
import { NOT_LIDARR } from "../../lidarrClient";
import { AxiosError } from "axios";

describe("failureReason", () => {
    it("keeps the text of an error written for a person", () => {
        expect(failureReason(new UserFacingError("Album MBID is required"))).toBe("Album MBID is required");
        expect(failureReason(new ConfigurationError("No download source is set up"))).toBe(
            "No download source is set up"
        );
        expect(failureReason(new IntegrationError("Soulseek credentials not configured", "soulseek"))).toBe(
            "Soulseek credentials not configured"
        );
        const lidarr = new AcquisitionError('Lidarr doesn\'t know "Blue"', AcquisitionErrorType.ALBUM_NOT_FOUND, false);
        expect(failureReason(lidarr)).toBe('Lidarr doesn\'t know "Blue"');
    });

    it("hides any other error's text behind a plain sentence", () => {
        const prisma = new Error("Invalid `prisma.downloadJob.update()` invocation: Can't reach database server");
        expect(failureReason(prisma, "Soulseek")).toBe(UNEXPECTED_FAILURE);
        expect(failureReason("a thrown string")).toBe(UNEXPECTED_FAILURE);
        expect(failureReason(undefined)).toBe(UNEXPECTED_FAILURE);
    });

    it("says the source could not be reached when the connection failed", () => {
        const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5030"), { code: "ECONNREFUSED" });
        const hungUp = Object.assign(new Error("socket hang up"), { code: "ECONNRESET", isAxiosError: true });
        expect(failureReason(refused, "Soulseek")).toBe("Soulseek could not be reached");
        expect(failureReason(hungUp, "Lidarr")).toBe("Lidarr could not be reached");
    });

    it("reads every socket code the Soulseek peer faults know, and a failed name lookup, as not reached", () => {
        for (const code of [
            "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH",
            "ENOTFOUND", "EAI_AGAIN",
        ]) {
            expect(failureReason(Object.assign(new Error(code), { code }), "Soulseek")).toBe(
                "Soulseek could not be reached"
            );
        }
        const inherited = Object.assign(new Error("odd"), { code: "constructor" });
        expect(failureReason(inherited, "Soulseek")).toBe(UNEXPECTED_FAILURE);
    });

    it("says the source answered with an error, by its HTTP status", () => {
        const answered = Object.assign(new Error("Request failed with status code 401"), {
            isAxiosError: true,
            response: { status: 401, data: { message: "secret detail" } },
        });
        expect(failureReason(answered, "Lidarr")).toBe("Lidarr answered with an error (HTTP 401)");
    });

    it("tells a person to check the address when it answered but is not Lidarr, whatever the source label", () => {
        const wrongKey = new AxiosError("The address answered 401: check the Lidarr API key", NOT_LIDARR);
        const notLidarr = new AxiosError("The address answered 200, but not as Lidarr", NOT_LIDARR);
        expect(failureReason(wrongKey, "Lidarr")).toBe("The address answered 401: check the Lidarr API key");
        expect(failureReason(notLidarr, "Lidarr")).toBe("The address answered 200, but not as Lidarr");
        expect(failureReason(notLidarr)).toBe("The address answered 200, but not as Lidarr");
    });

    it("says the source took too long when its request was aborted", () => {
        const aborted = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
        const timedOut = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
        expect(failureReason(aborted, "Soulseek")).toBe("Soulseek took too long to answer");
        expect(failureReason(timedOut, "Lidarr")).toBe("Lidarr took too long to answer");
    });

    it("says what is wrong with this machine's disk, with or without a source", () => {
        const full = Object.assign(new Error("ENOSPC: no space left on device, write '/music/a.flac'"), { code: "ENOSPC" });
        const readOnly = Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
        const denied = Object.assign(new Error("EACCES: permission denied, open '/music/a.flac'"), { code: "EACCES" });
        expect(failureReason(full)).toBe("The disk is full");
        expect(failureReason(readOnly, "Soulseek")).toBe("The disk is read-only");
        expect(failureReason(denied, "Soulseek")).toBe("Kima is not allowed to write the file");
        const folder = Object.assign(new Error("EISDIR: illegal operation on a directory"), { code: "EISDIR" });
        expect(failureReason(folder, "Soulseek")).toBe("A folder is in the way of the file");
    });

    it("words the unexpected failure as the sentence the iOS handoff and changelog promise", () => {
        expect(UNEXPECTED_FAILURE).toBe("Something went wrong on the server; the log has the details");
    });

    it("gives the plain sentence for a connection fault with no source named", () => {
        const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), { code: "ECONNREFUSED" });
        expect(failureReason(refused)).toBe(UNEXPECTED_FAILURE);
    });
});
