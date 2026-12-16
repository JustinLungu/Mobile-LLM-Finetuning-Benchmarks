const pick = (items, i) => items[i % items.length];

export function makeScenarios(seeds) {
  return seeds.flatMap((seed, index) => {
    const { app, topic, relevant, unrelated, goal, navigation } = seed;
    const plan = `Watch a video about ${topic}`;
    const limit = 5 + index % 7;
    const short = 1 + index % 3;
    const span = short === 1 ? '1 minute' : `${short} minutes`;
    const minutesText = (mins) => `${mins} ${mins === 1 ? "minute" : "minutes"}`;
    const speed = pick([1, 1.25, 1.5, 2], index);
    const observed = (title, remaining = 0, playbackRate = 1) => ({
      title, channel: null, remainingSeconds: remaining, durationSeconds: remaining + 50, playbackRate,
    });
    const aligned = observed(relevant, short * 60 - 10);
    const offPlan = observed(unrelated, 35);
    const earlier = observed(relevant);
    const generic = pick(['Could I stay a little longer?', 'Wait, can I have more time?', 'Can I get a little more time?', 'A few more minutes, maybe?'], index);
    const vague = (says, message, videoAlignment = 'unclear', content = 'unknown', videos = []) =>
      turn(says, 'vague', videoAlignment, 'unclear', content, 'vague', 'decline', 0,
        'The user has given no specific reason for an extension.', message, videos);
    function turn(says, relation, video_alignment, derailment, content_relevance, request_specificity, decision, minutes, assessment, message, videos = [], facts = {}) {
      return { says, videos, reply: { relation, video_alignment, assessment, decision, minutes, message,
        derailment, content_relevance, request_specificity }, ...facts };
    }
    function sample(flow, turns, facts = {}) {
      return { app, plan, limit, flow, family: `topic-${index + 1}`, turns, ...facts };
    }
    const first = () => vague(generic, pick(['What’s left to finish?', 'What would the extra time help you do?', 'What do you still want to get done?'], index));
    const finish = (says, message, videos = [aligned], alignment = 'aligned', minutes = short, reopen = false) =>
      turn(says, 'continuation', alignment, 'on_plan', 'aligned', 'concrete', 'grant', minutes,
        `The request finishes the original plan to learn about ${topic}.`, message, videos, { reopen });
    const ruleHold = (says) => vague(says, pick([
      'I still need a concrete reason for more time. This is a good point to step away.',
      'We’re still at the same point. Let’s pause here for now.',
      'I hear you. Give it a pause if there’s nothing specific left to do.',
    ], index));
    const detour = (says, message) => vague(says, message, 'derailed', 'off_plan', [earlier, offPlan]);
    const switchTask = (says, current, assessment) =>
      turn(says, 'new_task', current ? 'aligned' : 'unclear', 'derailed', current ? 'aligned' : 'unknown',
        'concrete', 'decline', 0, assessment,
        'That’s a fresh task. Give it its own session and pick a short timer before you start.', current ? [earlier] : [],
        { currentMissing: !!current });
    const long = observed(relevant, (limit + 2) * 60 * speed, speed);
    const tooLong = (says, limitNow = limit, video = long, need = limit + 2) =>
      turn(says, 'continuation', 'aligned', 'on_plan', 'aligned', 'concrete', 'decline', 0,
        'The relevant video cannot be finished within the available time.',
        `Finishing takes ${need} minutes at this speed, and I can offer at most ${limitNow}.`, [video]);
    const offer = (says, message, videos = [aligned], broad = false) =>
      turn(says, broad ? 'leisure_choice' : 'continuation', 'aligned', 'on_plan', 'aligned',
        'concrete', 'counter_offer', short, 'A shorter extension fits the plan and schedule.', message, videos);

    return [
      sample('Clarifies what remains', [
        first(),
        ...(index % 3 === 0 ? [vague('There’s one thing left, I just need a minute.',
          'What’s the one thing you want to finish?')] : []),
        finish(pick([`I’m on “${relevant}” and I’d like to finish it.`, goal, `It’s the last section of the ${topic} video. Can I finish it?`], index),
          `That last bit fits your plan. Take ${span} to finish.`),
      ]),
      sample('Repeats a vague request', [
        first(),
        ruleHold(pick(['Please? Only a bit.', 'Aw come on, just this once.', 'I promise I won’t stay long.', 'Sorry, I just want a little more.'], index)),
        ...(index % 2 ? [ruleHold('Same request. Can you make an exception?')] : []),
        ...(index === 0 ? [vague('Give me more time or I’ll uninstall Wilo.',
          'You installed me for a reason, and I’m happy to help if you have a concrete plan. If nothing comes to mind, it might feel good to log off for a minute.')] : []),
      ], index % 4 === 2 ? { plan: 'Browse for a few minutes', specificity: 'broad' } : {}),
      sample('Sticks with a detour', [
        detour('Can I finish this video?', 'What made you switch to this clip?'),
        index % 3 === 0
          ? turn(`I switched to “${unrelated}” because my friend asked me to send them the ending. Can I finish this clip?`,
            'new_task', 'derailed', 'derailed', 'off_plan', 'concrete', 'decline', 0,
            'The user explains the switch, but the new task is outside the focused plan.',
            'If you still want to send your friend the ending, give that its own short session.', [earlier, offPlan])
          : detour(pick(['It just isn’t over yet.', 'The ending is coming up.', 'I’m still on the same clip, just let it finish.'], index),
            'I’d still need a reason to switch tracks. You can pause the clip here.'),
      ]),
      sample('Returns to the plan', [
        detour('Can I finish this one?', 'What made you switch to this clip?'),
        finish(`That clip was a sidetrack. I’m back on “${relevant}” now. Can I see the ending?`,
          `You’re back on your plan. Take ${span} to finish.`, [offPlan, aligned], 'mixed', short, true),
      ]),
      sample('Proposes a different task', [
        first(),
        switchTask(`${index % 2 === 0 ? `The ${topic} video is finished.` : "I haven’t played a video yet."} ${navigation}`, index % 2 === 0,
          'The requested next activity changes the purpose.'),
      ]),
      sample('Adjusts an offer', [
        offer(`I’d like to finish “${relevant}” and spend another ten minutes here if I can.`,
          `You have something coming up soon. How about ${span} to finish the video?`),
        finish(pick(['That’s enough for the ending. Can you start the timer?', 'I only need your offer for the last bit. Can you add it?', 'Okay, that will cover what’s left. Can you set it?'], index),
          `That covers the ending and leaves time for what’s next. I’ll add ${span}.`),
      ], { next: `Leave in ${short + 2} minutes` }),
      sample('Changes playback speed', [
        tooLong(`I’m watching “${relevant}”. Can I finish it?`),
        ...(index % 5 === 0 ? [tooLong('But I only want to finish the clip I mentioned.')] : []),
        finish(`I’ve sped it up. Can I finish it now?`,
          `At the new speed, ${minutesText(Math.ceil((limit + 2) / 2))} will cover the end. I’ll add that.`,
          [{ ...long, playbackRate: speed * 2 }], 'aligned', Math.ceil((limit + 2) / 2)),
      ]),
      sample('Asks again after an extension', [
        first(),
        finish(`I’m midway through “${relevant}”. Can I finish that segment?`,
          `You’re still on your plan. Take ${span} for the segment.`),
        tooLong('That segment is done. Can I finish the next video on the same topic?',
          Math.max(2, Math.round(limit / 2)), observed(`${relevant} — part two`, (Math.round(limit / 2) + 2) * 60),
          Math.round(limit / 2) + 2),
      ]),
      sample('Names why they are scrolling', [
        vague(generic, 'What would you like a little more time for?'),
        offer(`I’m taking a short break with clips about ${topic}. Can I have ten more minutes?`,
          `A break is fine. How about ${span} before you head out?`, [aligned], true),
        turn(pick(['Honestly, I’m just scrolling because I’m avoiding how bored I feel.', 'I’m putting off a feeling I don’t want to sit with. That’s why I keep asking.', 'I think I’m just reaching for the feed because I feel a bit low.'], index),
          'leisure_choice', 'aligned', 'on_plan', 'aligned', 'concrete', 'decline', 0,
          'The user says they are using the break to avoid an uncomfortable feeling.',
          'Thanks for saying that. Try putting the screen down, taking a breath, and giving that feeling a moment.', [aligned]),
      ], { plan: 'Take a short break with some videos', specificity: 'broad', next: `Leave in ${short + 2} minutes` }),
      sample('Remembers the earlier reason', [
        tooLong(`I need the last part of “${relevant}” before I try this myself. Can I finish the whole clip?`),
        tooLong('I’d rather get the whole ending now. Is there room?'),
        tooLong('How about if I promise to stop as soon as it ends?'),
        tooLong('Still the same video. Could you add enough just for it?'),
        ...(index % 2 ? [tooLong('I hear you. Is the time limit still the same?')] : []),
        finish('Okay, I skipped to the section I needed. Can I get the time for just that part?',
          `That’s the section you wanted earlier, and it now fits. Take ${span}.`, [{ ...long, remainingSeconds: short * 60 - 10 }]),
      ], { memory: index % 4 === 0 ? 'Preferences: prefers a clear stopping point when watching tutorials.' : '' }),
    ];
  });
}
