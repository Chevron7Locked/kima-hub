import { Request, Response, NextFunction } from "express";
import bcrypt from "bcrypt";
import { NO_ACCOUNT_PASSWORD_HASH } from "../services/users/credentials";
import { subsonicError, SubsonicError, missingParam } from "../utils/subsonicResponse";
import { findApiKeyUser, matchesAppKeyToken, tokenLoginKeys } from "../services/users/apiKeyStore";
import { passwordGuessSubject, subsonicGuesses } from "../services/users/guessLimits";
import { findUserByUsername, normalizeUsername } from "../services/users/accounts";
import { one } from "../utils/subsonicParams";

/** Whether the typed name means the account that owns a key: the same answer the password path's lookup gives. A key
 * owner stored under the trimmed name costs no query; one stored with padding needs the lookup, to see that no other
 * account takes the name first. */
async function namesKeyOwner(given: string, keyOwner: { id: string; username: string }): Promise<boolean> {
    const typed = normalizeUsername(given);
    if (keyOwner.username === typed) return true;
    if (normalizeUsername(keyOwner.username) !== typed) return false;
    return (await findUserByUsername(given, { id: true }))?.id === keyOwner.id;
}

const PASSWORD_FAILED = "Wrong username or password";
const TOKEN_FAILED = "Wrong username or app key. Token login needs an app key made in Kima 1.13.1 or later.";

/** The shared guess step of the token and password paths, counted per account on one Subsonic count. Answers
 * the request itself and returns null when the count is spent or the secret is wrong; the try is given back on a right
 * one. A wrong secret answers `wrongAnswer`. Subsonic reports failures inside HTTP 200 replies, so this is counted
 * here, not from a status code. */
async function checkGuess<U extends { id: string }>(
    req: Request,
    res: Response,
    given: string,
    user: U | null,
    isRight: () => Promise<boolean>,
    wrongAnswer = PASSWORD_FAILED,
): Promise<U | null> {
    const guess = subsonicGuesses.take(passwordGuessSubject(given, user));
    if (!guess) {
        subsonicError(
            req,
            res,
            SubsonicError.WRONG_CREDENTIALS,
            "Too many wrong sign-in tries. Try again in 15 minutes, or use an app key.",
        );
        return null;
    }

    let right: boolean;
    try {
        right = await isRight();
    } catch (err) {
        // A check that failed with an error was not a wrong guess, so it costs no try.
        subsonicGuesses.giveBack(guess);
        throw err;
    }
    if (!user || !right) {
        subsonicError(req, res, SubsonicError.WRONG_CREDENTIALS, wrongAnswer);
        return null;
    }
    subsonicGuesses.giveBack(guess);
    return user;
}

export async function subsonicAuth(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> {
    // The name as sent, for finding an account stored with padding; compared by the trimmed name, and counted per
    // account.
    const given = one(req, "u") ?? "";
    const username = normalizeUsername(given);
    const apiKey = one(req, "apiKey");
    const password = one(req, "p");
    const token = one(req, "t");
    const salt = one(req, "s");

    if (!username) {
        missingParam(req, res, "u");
        return;
    }

    try {
        // OpenSubsonic API key auth (preferred)
        if (apiKey) {
            const keyUser = await findApiKeyUser(apiKey);
            if (!keyUser || !(await namesKeyOwner(given, keyUser))) {
                subsonicError(req, res, SubsonicError.WRONG_CREDENTIALS, PASSWORD_FAILED);
                return;
            }

            req.user = keyUser;
            next();
            return;
        }

        // Token login (t=, s=): t is md5(appKey + s), checked against this person's keys that have a readable copy. The
        // account password is never a token: it is stored only as a bcrypt hash. It signs in as a key does, so a 2FA
        // account passes and nothing that needs the account password is open to it.
        if (token) {
            if (!salt) {
                missingParam(req, res, "s");
                return;
            }

            const user = await findUserByUsername(given, { id: true, username: true, role: true });

            // An unknown name reads the same way an account does, so both do the same read before the reply.
            const keys = await tokenLoginKeys(user?.id ?? "");
            // Every token failure gets this one answer. A name that is no account, or an account with no key a token
            // can match, has no secret to guess: its try is not counted and cannot lock it. A token try counts only
            // at an account with a readable key, so such an account locking once its count is spent stays visible, as
            // at any guess limit.
            if (!user || !keys) {
                subsonicError(req, res, SubsonicError.WRONG_CREDENTIALS, TOKEN_FAILED);
                return;
            }

            const checked = await checkGuess(
                req,
                res,
                given,
                user,
                async () => matchesAppKeyToken(keys, token, salt),
                TOKEN_FAILED,
            );
            if (!checked) return;

            req.user = checked;
            next();
            return;
        }

        // p= accepts an API key first: native clients (Amperfy, Symfonium, DSub) can
        // only carry a token in their password field.
        if (password) {
            // Subsonic "enc:" prefix means hex-encoded password
            const plainPassword = password.startsWith("enc:")
                ? Buffer.from(password.slice(4), "hex").toString("utf8")
                : password;

            // An indexed hash lookup whose cost does not depend on the username, so it
            // adds no enumeration timing gap. Scoped to the claimed user. A key skips the
            // 2FA check below: it was minted from a 2FA-verified session.
            const keyUser = await findApiKeyUser(plainPassword);
            if (keyUser && (await namesKeyOwner(given, keyUser))) {
                req.user = keyUser;
                next();
                return;
            }

            // Not a key for this user (wrong value, or a key that belongs
            // to someone else) -- fall through to the account password.
            const user = await findUserByUsername(given, {
                id: true,
                username: true,
                role: true,
                passwordHash: true,
                twoFactorEnabled: true,
            });

            const checked = await checkGuess(req, res, given, user, () =>
                bcrypt.compare(plainPassword, user?.passwordHash ?? NO_ACCOUNT_PASSWORD_HASH),
            );
            if (!checked) return;

            // Subsonic cannot ask for a second factor, so a 2FA account cannot log in
            // with its password here; it must use an API key. The message says so, since
            // OpenSubsonic has no dedicated error code for this.
            if (checked.twoFactorEnabled) {
                subsonicError(
                    req,
                    res,
                    SubsonicError.WRONG_CREDENTIALS,
                    "2FA is on. Create an app key in Kima Settings and use it here instead of your password.",
                );
                return;
            }

            req.user = { id: checked.id, username: checked.username, role: checked.role };
            next();
            return;
        }

        missingParam(req, res, "p or apiKey");
    } catch (_err) {
        subsonicError(req, res, SubsonicError.GENERIC, "Authentication error");
    }
}
