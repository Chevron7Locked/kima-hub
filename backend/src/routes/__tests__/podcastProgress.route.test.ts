/**
 * POST /podcasts/:podcastId/episodes/:episodeId/progress: a missing episode is a 404 and a body
 * without a position is a 400, never a 500; the shapes clients already send keep working.
 * Real router, real database.
 */
jest.mock("../../middleware/auth", () => require("./helpers/podcastRoute").podcastAuthMock("u_podprog"));

import express from "express";
import request from "supertest";
import podcastRoutes from "../podcasts";
import { prisma } from "../../utils/db";
import { mountAsServer } from "./helpers/serverMount";

const P = "pod_progress_route";
const app = express();
app.use(express.json());
mountAsServer(app, "/podcasts", podcastRoutes, "/api/podcasts");

beforeAll(async () => {
    await prisma.user.upsert({ where: { id: "u_podprog" }, create: { id: "u_podprog", username: "u_podprog", passwordHash: "x" }, update: {} });
    await prisma.podcast.deleteMany({ where: { id: P } });
    await prisma.podcast.create({
        data: {
            id: P,
            feedUrl: "https://feeds.example.invalid/progress",
            title: "Show",
            episodes: { create: [{ id: `${P}-ep`, guid: "g1", title: "E1", audioUrl: "https://a.invalid/1.mp3", duration: 600, publishedAt: new Date() }] },
        },
    });
});

afterAll(async () => {
    await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
    await prisma.podcast.deleteMany({ where: { id: P } });
    await prisma.user.deleteMany({ where: { id: "u_podprog" } });
});

const url = (episodeId: string) => `/podcasts/${P}/episodes/${episodeId}/progress`;

it("saves a position past the stored length", async () => {
    const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: 650, duration: 700 });
    expect(res.status).toBe(200);
    const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
    expect(row.currentTime).toBe(650);
});

it("accepts numbers sent as strings, and a missing duration keeps the stored one", async () => {
    expect((await request(app).post(url(`${P}-ep`)).send({ currentTime: 30, duration: 700 })).status).toBe(200);
    const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: "120" });
    expect(res.status).toBe(200);
    const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
    expect(row.currentTime).toBe(120);
    expect(row.duration).toBe(700);
});

it("answers 404 for an episode that does not exist", async () => {
    const res = await request(app).post(url("no_such_episode")).send({ currentTime: 10, duration: 20 });
    expect(res.status).toBe(404);
});

it("answers 400 without a position", async () => {
    const res = await request(app).post(url(`${P}-ep`)).send({ duration: 20 });
    expect(res.status).toBe(400);
});

it("counts an episode finished from 95% of its length on, whatever the client says, and unfinished again when replayed from early on", async () => {
    const row = () => prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
    const save = (body: Record<string, unknown>) => request(app).post(url(`${P}-ep`)).send(body);

    expect((await save({ currentTime: 560, duration: 600 })).status).toBe(200);
    expect((await row()).isFinished).toBe(false);

    const near = await save({ currentTime: 570, duration: 600 });
    expect(near.body.progress.isFinished).toBe(true);
    expect((await row()).isFinished).toBe(true);

    // No length sent: a stored or feed length may be short of the audio, so nothing is decided from it.
    await save({ currentTime: 30, duration: 600 });
    expect((await row()).isFinished).toBe(false);
    await save({ currentTime: 590 });
    expect((await row()).isFinished).toBe(false);
    await save({ currentTime: 600, isFinished: true });
    expect((await row()).isFinished).toBe(true);
});

it("answers 400 for a negative or non-finite position, and stores nothing", async () => {
    await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
    for (const currentTime of [-5, "abc", "Infinity", {}, null, "", false, []]) {
        const res = await request(app).post(url(`${P}-ep`)).send({ currentTime, duration: 600 });
        expect(res.status).toBe(400);
    }
    expect(await prisma.podcastProgress.count({ where: { userId: "u_podprog" } })).toBe(0);
});

it("holds a position past the length the player sent with the save to that length", async () => {
    await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
    const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: 700, duration: 600 });
    expect(res.status).toBe(200);
    const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
    expect(row.currentTime).toBe(600);
    expect(res.body.progress.currentTime).toBe(600);
});

it("does not hold a position to a stored or feed length, which can be short of the audio", async () => {
    await request(app).post(url(`${P}-ep`)).send({ currentTime: 10, duration: 600 });
    const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: 650 });
    expect(res.status).toBe(200);
    const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
    expect(row.currentTime).toBe(650);
});

it("stores the position when the duration is null, not a number or not finite, and holds it to no length", async () => {
    for (const duration of [null, "abc", "Infinity", "", -5, {}, []]) {
        await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
        const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: 650, duration });
        expect(res.status).toBe(200);
        const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
        expect(row.currentTime).toBe(650);
        expect(row.duration).toBe(0);
    }
});

it("keeps the stored length when a later save sends a null duration", async () => {
    await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
    await request(app).post(url(`${P}-ep`)).send({ currentTime: 10, duration: 600 });
    const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: 20, duration: null });
    expect(res.status).toBe(200);
    const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
    expect(row.currentTime).toBe(20);
    expect(row.duration).toBe(600);
});

it("keeps the stored length when a later save sends a duration of zero, which is no length", async () => {
    for (const zero of [0, "0"]) {
        await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
        await request(app).post(url(`${P}-ep`)).send({ currentTime: 10, duration: 600 });
        const res = await request(app).post(url(`${P}-ep`)).send({ currentTime: 20, duration: zero });
        expect(res.status).toBe(200);
        const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
        expect(row.currentTime).toBe(20);
        expect(row.duration).toBe(600);
    }
});

describe("the percent of a save that sent no length", () => {
    const NOLEN = `${P}-nolen`;
    const save = (episodeId: string, body: Record<string, unknown>) => request(app).post(url(episodeId)).send(body);

    beforeAll(async () => {
        await prisma.podcastEpisode.create({
            data: { id: NOLEN, podcastId: P, guid: "g0", title: "No length", audioUrl: "https://a.invalid/0.mp3", duration: 0, publishedAt: new Date() },
        });
        await prisma.podcastSubscription.create({ data: { userId: "u_podprog", podcastId: P } });
    });

    beforeEach(async () => {
        await prisma.podcastProgress.deleteMany({ where: { userId: "u_podprog" } });
    });

    afterAll(async () => {
        await prisma.podcastSubscription.deleteMany({ where: { userId: "u_podprog" } });
    });

    it("uses the episode's own length when the row has none, in the save reply and in the show's list", async () => {
        const res = await save(`${P}-ep`, { currentTime: 150 });
        expect(res.body.progress.progress).toBe(25);
        const row = await prisma.podcastProgress.findUniqueOrThrow({ where: { userId_episodeId: { userId: "u_podprog", episodeId: `${P}-ep` } } });
        expect(row.duration).toBe(0);

        const list = await request(app).get(`/podcasts/${P}`);
        expect(list.body.episodes.find((e: { id: string }) => e.id === `${P}-ep`).progress.progress).toBe(25);
    });

    it("prefers the length stored from a save to the episode's", async () => {
        const res = await save(`${P}-ep`, { currentTime: 150, duration: 300 });
        expect(res.body.progress.progress).toBe(50);
    });

    it("stays 0 when neither the row nor the episode has a length", async () => {
        const res = await save(NOLEN, { currentTime: 150 });
        expect(res.body.progress.progress).toBe(0);
    });
});
