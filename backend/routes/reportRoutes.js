const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort } = require('../middleware/scope');
const Allocation = require('../models/Allocation');
const SecondMarker = require('../models/SecondMarker');
const Module = require('../models/Module');
const User = require('../models/User');
const { buildStatistics, validateSecondMarkers } = require('../services/secondMarkerAllocator');
const XLSX = require('xlsx');

const router = express.Router();

// Same shape as buildStatistics().supervisorPairStats, built from names only (imported records may
// not have every supervisor account behind them).
function statisticsFromNames(rows) {
    const by = new Map();
    const get = (n) => { if (!by.has(n)) by.set(n, { supervisorName: n, supervisionCount: 0, secondMarkingCount: 0, pairs: new Set() }); return by.get(n); };
    rows.forEach(r => {
        const s = r.supervisorName || 'Unknown', m = r.secondMarkerName || 'Unknown';
        get(s).supervisionCount++;
        get(m).secondMarkingCount++;
        get(s).pairs.add(m);
    });
    return {
        supervisorPairStats: [...by.values()].sort((a, b) => a.supervisorName.localeCompare(b.supervisorName)).map(x => ({
            supervisorName: x.supervisorName,
            supervisionCount: x.supervisionCount,
            secondMarkingCount: x.secondMarkingCount,
            uniquePairs: x.pairs.size,
            pairs: [...x.pairs]
        }))
    };
}

router.get('/excel', auth, authorize('admin', 'moduleAdmin'), resolveCohort(), async (req, res) => {
    try {
        console.log('=== Starting Report Generation ===');
        const cohortId = req.cohortId;

        const allocations = await Allocation.getAll(cohortId);
        const supervisors = await User.getSupervisorsInCohort(cohortId); // capacity = capacity in this cohort
        const students = await User.getStudentsInCohort(cohortId);

        // Create student email map
        const studentEmailMap = new Map();
        students.forEach(student => {
            studentEmailMap.set(student.username, student.email || 'N/A');
        });

        if (!allocations || allocations.length === 0) {
            return res.status(400).json({
                message: 'No allocations found. Please run the allocation process first.'
            });
        }

        // Supervisor load, counted from this cohort's allocations
        const countBySupervisor = new Map();
        allocations.forEach(a => {
            if (a.supervisorId) countBySupervisor.set(a.supervisorId.toString(), (countBySupervisor.get(a.supervisorId.toString()) || 0) + 1);
        });
        const supervisorCapacity = new Map();
        supervisors.forEach(supervisor => {
            supervisorCapacity.set(supervisor._id.toString(), {
                supervisorName: supervisor.name,
                current: countBySupervisor.get(supervisor._id.toString()) || 0,
                capacity: supervisor.capacity || 0
            });
        });

        // Prepare data for Sheet 1: Allocations
        const allocationData = allocations.map(allocation => {
            const supervisorInfo = allocation.supervisorId ?
                supervisorCapacity.get(allocation.supervisorId.toString()) : null;

            return {
                'Student ID': allocation.studentUsername,
                'Student Name': allocation.studentName,
                'Supervisor Name': allocation.supervisorName || 'Not Assigned',
                'Supervisor Capacity': supervisorInfo ?
                    `${supervisorInfo.current}/${supervisorInfo.capacity}` : 'N/A',
                // custom titles already end in '*' (added when they were allocated)
                'Allocated Title': allocation.title,
                'Custom Title': allocation.isCustomTitle ? 'Yes' : 'No',
                'Needs Supervisor': allocation.needsSupervisor ? 'Yes' : 'No',
                'Allocation Date': allocation.allocatedAt ?
                    new Date(allocation.allocatedAt).toLocaleDateString() : 'N/A'
            };
        });

        // Sheet 2 uses the STORED second marker allocation (the one the administrator generated)
        const storedRows = await SecondMarker.getByCohort(cohortId);
        const supervised = allocations.filter(a => a.supervisorId);
        // Rows imported from an archived year are reported exactly as they were recorded
        const historical = storedRows.length > 0 && storedRows.every(r => r.isHistorical);
        const secondMarkerStatistics = historical ? statisticsFromNames(storedRows) : buildStatistics(supervised, storedRows);
        const violations = storedRows.length > 0 && !historical ? validateSecondMarkers({ allocations, assignments: storedRows }) : [];

        const secondMarkerAssignments = storedRows.map(r => ({
            studentUsername: r.studentUsername,
            studentName: r.studentName || '',
            title: r.title,
            supervisorName: r.supervisorName,
            secondMarkerName: r.secondMarkerName
        }));

        // Prepare data for Sheet 2: VIVA Plan
        const vivaPlanData = secondMarkerAssignments.map(assignment => {
            // Split student name into first and last name
            const nameParts = assignment.studentName.split(' ');
            const firstName = nameParts[0] || '';
            const lastName = nameParts.slice(1).join(' ') || '';

            return {
                'Student ID': assignment.studentUsername,
                'Student First Name': firstName,
                'Student Last Name': lastName,
                'Student Email': studentEmailMap.get(assignment.studentUsername) || 'N/A',
                'Allocated Title': assignment.title,
                'Supervisor': assignment.supervisorName,
                '2nd Marker': assignment.secondMarkerName
            };
        });

        // If no second marker assignments, create empty structure
        if (vivaPlanData.length === 0) {
            vivaPlanData.push({
                'Student ID': 'No second marker assignments generated',
                'Student First Name': 'Run second marker assignment first',
                'Student Last Name': '',
                'Student Email': '',
                'Allocated Title': '',
                'Supervisor': '',
                '2nd Marker': ''
            });
        }

        // Create summary data for allocation sheet
        const allocationSummary = [
            {
                'Student ID': 'SUMMARY',
                'Student Name': `Total Allocations: ${allocations.length}`,
                'Supervisor Name': `Custom Titles: ${allocations.filter(a => a.isCustomTitle).length}`,
                'Supervisor Capacity': `Needs Supervisor: ${allocations.filter(a => a.needsSupervisor).length}`,
                'Allocated Title': `Regular Titles: ${allocations.filter(a => !a.isCustomTitle).length}`,
                'Custom Title': `Generated: ${new Date().toLocaleDateString()}`,
                'Needs Supervisor': '',
                'Allocation Date': ''
            }
        ];

        // Create supervisor capacity summary
        const supervisorSummary = [
            {
                'Student ID': 'SUPERVISOR CAPACITY',
                'Student Name': '=== SUPERVISOR CAPACITY SUMMARY ===',
                'Supervisor Name': '',
                'Supervisor Capacity': '',
                'Allocated Title': '',
                'Custom Title': '',
                'Needs Supervisor': '',
                'Allocation Date': ''
            }
        ];

        // Add supervisor capacity details
        Array.from(supervisorCapacity.values()).forEach(cap => {
            supervisorSummary.push({
                'Student ID': '',
                'Student Name': cap.supervisorName,
                'Supervisor Name': `${cap.current}/${cap.capacity}`,
                'Supervisor Capacity': cap.capacity > 0 ?
                    `${Math.round((cap.current / cap.capacity) * 100)}% utilized` : 'N/A',
                'Allocated Title': cap.current <= cap.capacity ? 'Within Capacity' : 'OVER CAPACITY',
                'Custom Title': '',
                'Needs Supervisor': '',
                'Allocation Date': ''
            });
        });

        // Combine all data for sheet 1
        const finalAllocationData = [...supervisorSummary, ...allocationSummary, ...allocationData];

        // Create second marker summary
        const secondMarkerSummary = [
            {
                'Student ID': 'SECOND MARKER STATISTICS',
                'Student First Name': '=== SECOND MARKER ASSIGNMENT SUMMARY ===',
                'Student Last Name': violations.length > 0
                    ? 'WARNING: supervision changed after generation - regenerate second markers'
                    : '',
                'Student Email': '',
                'Allocated Title': '',
                'Supervisor': '',
                '2nd Marker': ''
            }
        ];

        // Add second marker statistics if available
        if (storedRows.length > 0) {
            secondMarkerStatistics.supervisorPairStats.forEach(stat => {
                secondMarkerSummary.push({
                    'Student ID': '',
                    'Student First Name': stat.supervisorName,
                    'Student Last Name': `Supervises: ${stat.supervisionCount}, Marks: ${stat.secondMarkingCount}`,
                    'Student Email': `Unique 2nd Markers: ${stat.uniquePairs}`,
                    'Allocated Title': stat.pairs.join(', '),
                    'Supervisor': '',
                    '2nd Marker': ''
                });
            });
        } else {
            secondMarkerSummary.push({
                'Student ID': '',
                'Student First Name': 'No second marker statistics available',
                'Student Last Name': 'Run second marker assignment to generate statistics',
                'Student Email': '',
                'Allocated Title': '',
                'Supervisor': '',
                '2nd Marker': ''
            });
        }

        // Combine all data for sheet 2
        const finalVivaPlanData = [...secondMarkerSummary, ...vivaPlanData];

        // Create workbook with two sheets
        const wb = XLSX.utils.book_new();

        // Sheet 1: Allocations
        const ws1 = XLSX.utils.json_to_sheet(finalAllocationData);
        ws1['!cols'] = [
            { wch: 15 }, { wch: 25 }, { wch: 25 }, { wch: 20 },
            { wch: 50 }, { wch: 12 }, { wch: 15 }, { wch: 15 }
        ];
        XLSX.utils.book_append_sheet(wb, ws1, 'Allocations');

        // Sheet 2: VIVA Plan
        const ws2 = XLSX.utils.json_to_sheet(finalVivaPlanData);
        ws2['!cols'] = [
            { wch: 15 }, { wch: 20 }, { wch: 20 }, { wch: 25 },
            { wch: 50 }, { wch: 25 }, { wch: 25 }
        ];
        XLSX.utils.book_append_sheet(wb, ws2, 'VIVA Plan');

        // Generate buffer
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        // Set headers (module code + cohort in the file name)
        const mod = await Module.findById(req.cohort.moduleId);
        const safe = (s) => String(s || '').replace(/[^A-Za-z0-9_-]+/g, '_');
        const dateStr = new Date().toISOString().split('T')[0];
        const filename = `title_allocations_${safe(mod && mod.code)}_${safe(req.cohort.name)}_${dateStr}.xlsx`;

        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Length', buf.length);

        console.log(`=== Report Generated Successfully: ${allocations.length} records, ${storedRows.length} VIVA assignments ===`);
        res.send(buf);

    } catch (error) {
        console.error('=== Report Generation Error ===', error);
        res.status(500).json({
            message: 'Error generating report: ' + error.message
        });
    }
});

module.exports = router;
