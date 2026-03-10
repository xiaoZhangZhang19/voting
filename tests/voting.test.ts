import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { BankrunProvider, startAnchor } from "anchor-bankrun";
import { ProgramTestContext, Clock } from "solana-bankrun";
import { assert, expect } from "chai";

import { Voting } from "../target/types/voting";

const PROGRAM_ID = new PublicKey("2ntW41U1FYsysMTZutX94q9n5ySEz1KZx5krYCe1GrR8");

describe("voting", () => {
  let context: ProgramTestContext;
  let provider: BankrunProvider;
  let program: Program<Voting>;

  const POLL_ID = new BN(1);
  const POLL_DESCRIPTION = "Who should be the next president?";

  // bankrun 使用真实时间；2026-02 ≈ 1_772_000_000
  // POLL_START = 0（1970年，已过去），POLL_END = 2030年
  const POLL_START = new BN(0);
  const POLL_END = new BN(1_893_456_000);   // 2030-01-01

  before(async () => {
    context = await startAnchor(
      "",
      [{ name: "voting", programId: PROGRAM_ID }],
      []
    );
    provider = new BankrunProvider(context);
    program = new Program<Voting>(
      require("../target/idl/voting.json"),
      provider
    );
  });

  // ─── PDA 工具函数 ──────────────────────────────────────────────────────────

  function getPollPda(pollId: BN): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
      [pollId.toArrayLike(Buffer, "le", 8)],
      PROGRAM_ID
    );
    return pda;
  }

  function getCandidatePda(pollId: BN, candidateName: string): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
      [pollId.toArrayLike(Buffer, "le", 8), Buffer.from(candidateName)],
      PROGRAM_ID
    );
    return pda;
  }

  // ─── 测试组 1：initialize_poll ─────────────────────────────────────────────

  describe("initialize_poll", () => {
    it("成功初始化一个投票", async () => {
      const pollPda = getPollPda(POLL_ID);

      await program.methods
        .initializePoll(POLL_ID, POLL_DESCRIPTION, POLL_START, POLL_END)
        .accounts({
          signer: provider.wallet.publicKey,
          poll: pollPda,
        })
        .rpc();

      const pollAccount = await program.account.poll.fetch(pollPda);

      assert.equal(pollAccount.pollId.toNumber(), POLL_ID.toNumber(), "Poll ID 不匹配");
      assert.equal(pollAccount.description, POLL_DESCRIPTION, "描述不匹配");
      assert.equal(pollAccount.pollStart.toNumber(), POLL_START.toNumber(), "开始时间不匹配");
      assert.equal(pollAccount.pollEnd.toNumber(), POLL_END.toNumber(), "结束时间不匹配");
      assert.equal(pollAccount.candidateAmount.toNumber(), 0, "初始候选人数应为 0");
    });

    it("开始时间 >= 结束时间时应该失败", async () => {
      const badPollId = new BN(99);
      const pollPda = getPollPda(badPollId);

      try {
        await program.methods
          .initializePoll(badPollId, "Bad poll", new BN(100), new BN(50))
          .accounts({
            signer: provider.wallet.publicKey,
            poll: pollPda,
          })
          .rpc();
        assert.fail("应该抛出 InvalidPollTime 错误");
      } catch (err: any) {
        expect(err.message).to.include("InvalidPollTime");
      }
    });
  });

  // ─── 测试组 2：initialize_candidate ───────────────────────────────────────

  describe("initialize_candidate", () => {
    it("成功添加候选人 Alice", async () => {
      const pollPda = getPollPda(POLL_ID);
      const candidatePda = getCandidatePda(POLL_ID, "Alice");

      await program.methods
        .initializeCandidate("Alice", POLL_ID)
        .accounts({
          signer: provider.wallet.publicKey,
          poll: pollPda,
          candidate: candidatePda,
        })
        .rpc();

      const candidateAccount = await program.account.candidate.fetch(candidatePda);
      assert.equal(candidateAccount.candidateName, "Alice", "候选人名称不匹配");
      assert.equal(candidateAccount.candidateVotes.toNumber(), 0, "初始票数应为 0");

      const pollAccount = await program.account.poll.fetch(pollPda);
      assert.equal(pollAccount.candidateAmount.toNumber(), 1, "候选人数应为 1");
    });

    it("成功添加候选人 Bob", async () => {
      const pollPda = getPollPda(POLL_ID);
      const candidatePda = getCandidatePda(POLL_ID, "Bob");

      await program.methods
        .initializeCandidate("Bob", POLL_ID)
        .accounts({
          signer: provider.wallet.publicKey,
          poll: pollPda,
          candidate: candidatePda,
        })
        .rpc();

      const candidateAccount = await program.account.candidate.fetch(candidatePda);
      assert.equal(candidateAccount.candidateName, "Bob");
      assert.equal(candidateAccount.candidateVotes.toNumber(), 0);

      const pollAccount = await program.account.poll.fetch(pollPda);
      assert.equal(pollAccount.candidateAmount.toNumber(), 2, "候选人数应为 2");
    });

    it("候选人名称超过 32 字节时客户端应拒绝（PDA seed 限制）", async () => {
      // Solana PDA seed 最大 32 字节；超过该长度时客户端会在发送交易前抛出错误
      const longName = "A".repeat(33);
      try {
        getCandidatePda(POLL_ID, longName);
        assert.fail("应抛出 seed 长度超限错误");
      } catch (err: any) {
        expect(err.message).to.include("Max seed length");
      }
    });
  });

  // ─── 测试组 3：vote ────────────────────────────────────────────────────────

  describe("vote", () => {
    it("成功为 Alice 投票", async () => {
      const pollPda = getPollPda(POLL_ID);
      const candidatePda = getCandidatePda(POLL_ID, "Alice");

      await program.methods
        .vote("Alice", POLL_ID)
        .accounts({
          signer: provider.wallet.publicKey,
          poll: pollPda,
          candidate: candidatePda,
        })
        .rpc();

      const candidateAccount = await program.account.candidate.fetch(candidatePda);
      assert.equal(candidateAccount.candidateVotes.toNumber(), 1, "Alice 票数应为 1");
    });

    it("多次为 Bob 投票，累计票数正确", async () => {
      const pollPda = getPollPda(POLL_ID);
      const candidatePda = getCandidatePda(POLL_ID, "Bob");

      // bankrun 同一 slot 内相同交易会被视为重复，需要每次推进 slot
      for (let i = 0; i < 3; i++) {
        const currentClock = await context.banksClient.getClock();
        context.warpToSlot(currentClock.slot + BigInt(1));

        await program.methods
          .vote("Bob", POLL_ID)
          .accounts({
            signer: provider.wallet.publicKey,
            poll: pollPda,
            candidate: candidatePda,
          })
          .rpc();
      }

      const candidateAccount = await program.account.candidate.fetch(candidatePda);
      assert.equal(candidateAccount.candidateVotes.toNumber(), 3, "Bob 票数应为 3");
    });

    it("投票后验证最终票数并得出胜者", async () => {
      const alicePda = getCandidatePda(POLL_ID, "Alice");
      const bobPda = getCandidatePda(POLL_ID, "Bob");

      const aliceAccount = await program.account.candidate.fetch(alicePda);
      const bobAccount = await program.account.candidate.fetch(bobPda);

      assert.equal(aliceAccount.candidateVotes.toNumber(), 1);
      assert.equal(bobAccount.candidateVotes.toNumber(), 3);

      const winner = aliceAccount.candidateVotes.gt(bobAccount.candidateVotes)
        ? aliceAccount.candidateName
        : bobAccount.candidateName;
      assert.equal(winner, "Bob", "Bob 应为胜选者");

      console.log(`\n  投票结果: Alice=${aliceAccount.candidateVotes} 票, Bob=${bobAccount.candidateVotes} 票`);
      console.log(`  胜者: ${winner}`);
    });

    it("对已结束的投票不能投票（通过 bankrun setClock 模拟时间流逝）", async () => {
      // 创建一个有效期极短的 poll：结束时间 = unix_timestamp 1
      const expiredPollId = new BN(2);
      const expiredPollPda = getPollPda(expiredPollId);

      await program.methods
        .initializePoll(expiredPollId, "Expired poll", new BN(0), new BN(1))
        .accounts({
          signer: provider.wallet.publicKey,
          poll: expiredPollPda,
        })
        .rpc();

      const candidatePda = getCandidatePda(expiredPollId, "Dave");
      await program.methods
        .initializeCandidate("Dave", expiredPollId)
        .accounts({
          signer: provider.wallet.publicKey,
          poll: expiredPollPda,
          candidate: candidatePda,
        })
        .rpc();

      // 把 bankrun 时钟推进到 unix_timestamp = 2，超过 poll_end = 1
      const currentClock = await context.banksClient.getClock();
      context.setClock(
        new Clock(
          currentClock.slot,
          currentClock.epochStartTimestamp,
          currentClock.epoch,
          currentClock.leaderScheduleEpoch,
          BigInt(2)                 // 超过 poll_end = 1
        )
      );

      try {
        await program.methods
          .vote("Dave", expiredPollId)
          .accounts({
            signer: provider.wallet.publicKey,
            poll: expiredPollPda,
            candidate: candidatePda,
          })
          .rpc();
        assert.fail("应该抛出 PollEnded 错误");
      } catch (err: any) {
        expect(err.message).to.include("PollEnded");
      }

      // 恢复正常时钟
      context.setClock(
        new Clock(
          currentClock.slot,
          currentClock.epochStartTimestamp,
          currentClock.epoch,
          currentClock.leaderScheduleEpoch,
          BigInt(0)
        )
      );
    });

    it("未开始的投票不能投票（通过设置 poll_start 为未来时间）", async () => {
      // 创建一个尚未开始的 poll
      const futurePollId = new BN(3);
      const futurePollPda = getPollPda(futurePollId);
      const currentClock = await context.banksClient.getClock();
      const currentTime = Number(currentClock.unixTimestamp);

      // poll_start = 当前时间 + 10000 秒（未来）
      await program.methods
        .initializePoll(
          futurePollId,
          "Future poll",
          new BN(currentTime + 10000),
          new BN(currentTime + 20000)
        )
        .accounts({
          signer: provider.wallet.publicKey,
          poll: futurePollPda,
        })
        .rpc();

      const candidatePda = getCandidatePda(futurePollId, "Eve");
      await program.methods
        .initializeCandidate("Eve", futurePollId)
        .accounts({
          signer: provider.wallet.publicKey,
          poll: futurePollPda,
          candidate: candidatePda,
        })
        .rpc();

      try {
        await program.methods
          .vote("Eve", futurePollId)
          .accounts({
            signer: provider.wallet.publicKey,
            poll: futurePollPda,
            candidate: candidatePda,
          })
          .rpc();
        assert.fail("应该抛出 PollNotStarted 错误");
      } catch (err: any) {
        expect(err.message).to.include("PollNotStarted");
      }
    });
  });

  // ─── 测试组 4：账户数据验证 ────────────────────────────────────────────────

  describe("账户数据综合验证", () => {
    it("直接读取 Poll 账户数据验证字段完整性", async () => {
      const pollPda = getPollPda(POLL_ID);
      const pollAccount = await program.account.poll.fetch(pollPda);

      assert.isString(pollAccount.description, "description 应为字符串");
      assert.equal(pollAccount.pollId.toNumber(), 1, "poll_id 应为 1");
      assert.isTrue(pollAccount.candidateAmount.gte(new BN(2)), "候选人数应 ≥ 2");

      console.log(`\n  Poll: id=${pollAccount.pollId}, description="${pollAccount.description}"`);
      console.log(`  候选人数: ${pollAccount.candidateAmount}`);
    });

    it("直接读取 Candidate 账户数据验证 Alice 和 Bob 状态", async () => {
      const alicePda = getCandidatePda(POLL_ID, "Alice");
      const bobPda = getCandidatePda(POLL_ID, "Bob");

      const alice = await program.account.candidate.fetch(alicePda);
      const bob = await program.account.candidate.fetch(bobPda);

      assert.equal(alice.candidateName, "Alice");
      assert.isTrue(alice.candidateVotes.gte(new BN(0)));

      assert.equal(bob.candidateName, "Bob");
      assert.isTrue(bob.candidateVotes.gte(new BN(0)));

      console.log(`\n  Alice: ${alice.candidateVotes} 票`);
      console.log(`  Bob  : ${bob.candidateVotes} 票`);
    });

    it("验证 bankrun 时钟可以被正确读取和设置", async () => {
      const clock = await context.banksClient.getClock();
      assert.isDefined(clock.slot, "slot 应存在");
      assert.isDefined(clock.unixTimestamp, "unixTimestamp 应存在");

      // 把时钟推进到一个未来时间
      context.setClock(
        new Clock(
          clock.slot,
          clock.epochStartTimestamp,
          clock.epoch,
          clock.leaderScheduleEpoch,
          BigInt(999999)
        )
      );

      const updatedClock = await context.banksClient.getClock();
      assert.equal(updatedClock.unixTimestamp, BigInt(999999), "时钟应更新为 999999");

      // 恢复
      context.setClock(
        new Clock(
          clock.slot,
          clock.epochStartTimestamp,
          clock.epoch,
          clock.leaderScheduleEpoch,
          clock.unixTimestamp
        )
      );
    });
  });
});
